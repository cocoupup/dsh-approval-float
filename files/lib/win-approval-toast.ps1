# Posts or withdraws one Windows toast for dsh-approval-float.
#
# Called by files/lib/win-approval-toast.js in the plugin host process as:
#   powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File win-approval-toast.ps1 \
#       -Base64 <base64 JSON payload> [-RemoveTag <history tag>]
#
# The toast is posted under dsh-approval-float's own AUMID: win-approval-toast.js
# registers it (a DisplayName, an IconUri app logo and a CustomActivator) before
# the first toast goes out. On Windows 11 clicks come back through the
# dsh-approval-float:// protocol handler registered in HKCU; on Windows 10 the
# registered COM server receives the activations in the background instead.

param(
    [Parameter(Mandatory = $true)][string]$Base64,
    [string]$RemoveTag = "",
    # Report Windows' system-wide idle time (seconds since the last input) and exit.
    [switch]$IdleSeconds,
    # Report the current Windows user-notification state and exit. Queried in a
    # dedicated mode because CreateToastNotifier fails with 0x80073D54 in a plain
    # non-packaged shell; this branch exits before the WinRT types load, so the
    # query works from anywhere.
    [switch]$QueryNotificationState,
    # Diagnostic helper: resolve the toast scenario for an explicit QUNS state and
    # OS build, print it and exit without showing a notification. Used by the
    # offline regression to check the mapping below.
    [int]$ScenarioForState = -1,
    [int]$ScenarioOsBuild = 0,
    # Diagnostic helper: build and print the toast XML for the payload and exit
    # without loading WinRT or showing a notification.
    [switch]$RenderXml
)

$ErrorActionPreference = "Stop"

# QUNS state -> toast scenario. States 1-4 are suppressed (quiet time, fullscreen /
# presentation, D3D fullscreen, presentation mode); Windows 11 22H2+ can use
# "urgent", older builds use "alarm". The posting path resolves this in-process so
# a toast no longer needs a separate -QueryNotificationState PowerShell launch.
function Resolve-DshApprovalScenario {
    param([int]$State, [int]$Build, [int]$UrgentMinBuild = 22621)
    if ($State -ge 1 -and $State -le 4) {
        if ($Build -ge $UrgentMinBuild) { return "urgent" }
        return "alarm"
    }
    return "reminder"
}

if ($ScenarioForState -ge 0) {
    $scenarioBuild = $ScenarioOsBuild
    if ($scenarioBuild -le 0) { $scenarioBuild = [int][Environment]::OSVersion.Version.Build }
    [Console]::Out.Write("scenario=" + (Resolve-DshApprovalScenario -State $ScenarioForState -Build $scenarioBuild))
    exit 0
}

if ($IdleSeconds) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class DshApprovalIdle {
    [StructLayout(LayoutKind.Sequential)]
    public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
    [DllImport("user32.dll")]
    public static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);
    [DllImport("kernel32.dll")]
    public static extern uint GetTickCount();
}
'@
    $info = New-Object DshApprovalIdle+LASTINPUTINFO
    $info.cbSize = [uint32][System.Runtime.InteropServices.Marshal]::SizeOf([type][DshApprovalIdle+LASTINPUTINFO])
    $idleMs = [int64]0
    if ([DshApprovalIdle]::GetLastInputInfo([ref]$info)) {
        $tick = [int64][DshApprovalIdle]::GetTickCount()
        $idleMs = ($tick - [int64]$info.dwTime) -band 0xFFFFFFFF
    }
    $idleValue = [math]::Floor($idleMs / 1000)
    [Console]::Out.Write("idleSeconds=$idleValue")
    exit 0
}

if ($QueryNotificationState) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class DshApprovalQuns {
    [DllImport("shell32.dll")]
    public static extern int SHQueryUserNotificationState(out int state);
}
'@
    $state = 0
    $hr = [DshApprovalQuns]::SHQueryUserNotificationState([ref]$state)
    # 0=QUNS_NOT_PRESENT 1=QUNS_QUIET_TIME 2=QUNS_BUSY(app window fullscreen
    # or presentation running) 3=QUNS_RUNNING_D3D_FULL_SCREEN 4=QUNS_PRESENTATION_MODE
    # 5=QUNS_ACCEPTS_NOTIFICATIONS; see scenarioFor() in win-approval-toast.js,
    # which treats 1-4 as suppressed.
    [Console]::Out.Write("state=$state hr=$hr")
    exit 0
}

function XmlEscape([string]$Value) {
    if ($null -eq $Value) { return "" }
    return $Value.Replace("&", "&amp;").Replace("<", "&lt;").Replace(">", "&gt;").Replace('"', "&quot;").Replace("'", "&apos;")
}

$payloadText = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($Base64))
$payload = $payloadText | ConvertFrom-Json

# The host sends scenario "auto": query the user-notification state in this same
# process before building the XML. This avoids a separate PowerShell startup
# (and its Add-Type compile) for every toast.
$autoScenario = $false
$qunsState = 0
$scenarioName = ""
if ($payload.scenario -eq "auto") {
    $autoScenario = $true
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class DshApprovalQuns {
    [DllImport("shell32.dll")]
    public static extern int SHQueryUserNotificationState(out int state);
}
'@
    $null = [DshApprovalQuns]::SHQueryUserNotificationState([ref]$qunsState)
    $urgentMin = 22621
    if ($payload.urgentMinBuild) { $urgentMin = [int]$payload.urgentMinBuild }
    $scenarioName = Resolve-DshApprovalScenario -State $qunsState -Build ([int]$payload.osBuild) -UrgentMinBuild $urgentMin
}

if ($RemoveTag -ne "") {
    [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
    [Windows.UI.Notifications.ToastNotificationManager]::History.Remove($RemoveTag, "dsh-approval-float", $payload.aumid)
    exit 0
}

$title = XmlEscape $payload.title
$body = XmlEscape $payload.body

$visual = '<visual><binding template="ToastGeneric"><text>' + $title + '</text><text>' + $body + '</text></binding></visual>'

# How a click comes back depends on the Windows branch (see lib/win-toast.js):
# Windows 11 dispatches the protocol handler registered for dsh-notify-me://,
# while Windows 10 has no protocol activation for an unpackaged app and hands the
# click to the COM server named by the AUMID's CustomActivator instead. Buttons
# reach that server as background activations.
$activation = "protocol"
if ($payload.comActivation) { $activation = "background" }
$activationAttribute = ' activationType="' + $activation + '"'

$inputs = ""
$actionButtons = ""
if ($payload.inputToken) {
    $inputs = '<input id="message" type="text" placeHolderContent="' + (XmlEscape $payload.inputPlaceholder) + '" hintMaxLength="4000"/>'
    $sendArgs = "dsh-approval-float://send?token=" + $payload.inputToken
    $actionButtons += '<action content="' + (XmlEscape $payload.inputText) + '" activationType="background" hint-inputId="message" arguments="' + $sendArgs + '"/>'
}
if ($payload.allowToken) {
    $allowArgs = "dsh-approval-float://allow?token=" + $payload.allowToken
    $sessionArgs = "dsh-approval-float://allow-session?token=" + $payload.sessionToken
    $rejectArgs = "dsh-approval-float://reject?token=" + $payload.rejectToken
    $actionButtons += '<action content="' + (XmlEscape $payload.allowText) + '"' + $activationAttribute + ' arguments="' + $allowArgs + '"/>'
    if ($payload.sessionToken) {
        $actionButtons += '<action content="' + (XmlEscape $payload.sessionText) + '"' + $activationAttribute + ' arguments="' + $sessionArgs + '"/>'
    }
    $actionButtons += '<action content="' + (XmlEscape $payload.rejectText) + '"' + $activationAttribute + ' arguments="' + $rejectArgs + '"/>'
}
if ($payload.choices) {
    # Generic answer buttons (user questions): each choice carries its own
    # single-use token URL; one of them may be the plain "open DSH" action.
    foreach ($choice in @($payload.choices)) {
        $actionButtons += '<action content="' + (XmlEscape $choice.text) + '"' + $activationAttribute + ' arguments="' + (XmlEscape $choice.args) + '"/>'
    }
}
$actions = ""
if ($inputs -ne "" -or $actionButtons -ne "") { $actions = '<actions>' + $inputs + $actionButtons + '</actions>' }

# Body click: always go through our own protocol handler. The host records the
# click for the waiting plugin request, which then switches to the completed
# session; the plugin host also makes a best-effort attempt to raise DSH.
if ($payload.openToken) {
    $launch = ' launch="dsh-approval-float://open?token=' + $payload.openToken + '"' + $activationAttribute
} else {
    $launch = ' launch="dsh-approval-float://open"' + $activationAttribute
}

# Two alerts have to outlive the platform's own few seconds: an unanswered
# approval, and any alert under the "never close" policy — the page channel used
# to hold those itself. The scenario is resolved in-process from a QUNS query
# (Resolve-DshApprovalScenario): "reminder" is the default persistent shape, while
# "urgent" (Windows 11 22H2+) or "alarm" (Windows 10 / older) are the only
# scenarios whose banners break through focus-assist / quiet-hours / most
# fullscreen suppression (QUNS_BUSY et al), where plain reminders are silently
# folded into Action Center. An explicit payload.scenario is still honored for
# diagnostics; the host sends "auto".
$scenario = ""
if ($autoScenario) {
    $scenario = ' scenario="' + $scenarioName + '"'
} elseif ($payload.scenario -eq "urgent" -or $payload.scenario -eq "alarm" -or $payload.scenario -eq "reminder") {
    $scenario = ' scenario="' + $payload.scenario + '"'
}
$audio = if ($payload.audio) { $payload.audio } elseif (-not $payload.sound) { '<audio silent="true"/>' } else { '<audio loop="false"/>' }

# Toast schema order is visual -> audio -> actions; audio after actions makes
# Windows ignore the audio node (and can flag the content invalid), which used
# to pin the toast into silent reminder mode even when sound was requested.
$xml = '<toast' + $scenario + $launch + '>' + $visual + $audio + $actions + '</toast>'

if ($RenderXml) {
    # Print UTF-8 regardless of the console code page so diagnostics/tests read labels intact.
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    [Console]::Out.Write($xml)
    exit 0
}

[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null
$notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($payload.aumid)

$doc = New-Object Windows.Data.Xml.Dom.XmlDocument
$doc.LoadXml($xml)
$toast = [Windows.UI.Notifications.ToastNotification]::new($doc)
$toast.Group = "dsh-approval-float"
if ($payload.tag) { $toast.Tag = $payload.tag }
$notifier.Show($toast)
if ($autoScenario) {
    [Console]::Out.Write("state=$qunsState scenario=$scenarioName")
}
