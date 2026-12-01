# Posts or withdraws one Windows toast for dsh-notify-me.
#
# Called by lib/win-toast.js (host half) as:
#   powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File win-toast.ps1 \
#       -Base64 <base64 JSON payload> [-RemoveTag <history tag>]
#
# The toast is posted under dsh-notify-me's own AUMID: lib/win-toast.js
# registers it (a DisplayName, an IconUri app logo and a CustomActivator) before
# the first toast goes out. Borrowing the DSH shell's AUMID instead made Windows
# route every activation to DSH's COM activator, which silently dropped it — the
# buttons only dismissed the toast (issue #41). On Windows 11 the CustomActivator
# names an empty CLSID and clicks come back through the dsh-notify-me:// handler
# registered in HKCU; on Windows 10 it names a real COM server
# (lib/win-toast-activator.ps1) and the buttons activate in the background
# instead.

param(
    [Parameter(Mandatory = $true)][string]$Base64,
    [string]$RemoveTag = "",
    # Report the current Windows user-notification state and exit. Queried in a
    # dedicated mode because CreateToastNotifier fails with 0x80073D54 in a plain
    # non-packaged shell; this branch exits before the WinRT types load, so the
    # query works from anywhere.
    [switch]$QueryNotificationState
)

$ErrorActionPreference = "Stop"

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

[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null

function XmlEscape([string]$Value) {
    if ($null -eq $Value) { return "" }
    return $Value.Replace("&", "&amp;").Replace("<", "&lt;").Replace(">", "&gt;").Replace('"', "&quot;").Replace("'", "&apos;")
}

$payloadText = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($Base64))
$payload = $payloadText | ConvertFrom-Json
$notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($payload.aumid)

if ($RemoveTag -ne "") {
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
$actions = ""
if ($inputs -ne "" -or $actionButtons -ne "") { $actions = '<actions>' + $inputs + $actionButtons + '</actions>' }

# Body click: always go through our own protocol handler. The host records the
# click for the page, raises the main window from the Electron main process, and
# lets the plugin switch to the completed session.
# dsh://open used to be the launch target with no session; it never raised a
# minimized or tray-hidden window (issue #40), and when the shell had not
# registered it every click opened the Store dialog instead (issue #54), so the
# handler now records the click and launches nothing.
if ($payload.openToken) {
    $launch = ' launch="dsh-approval-float://open?token=' + $payload.openToken + '"' + $activationAttribute
} else {
    $launch = ' launch="dsh-approval-float://open"' + $activationAttribute
}

# Two alerts have to outlive the platform's own few seconds: an unanswered
# approval, and any alert under the "never close" policy — the page channel used
# to hold those itself. The host half picks the scenario (see win-approval-toast.js):
# "reminder" is the default persistent shape, while "urgent" (Windows 11 22H2+) or
# "alarm" (Windows 10 / older) are the only scenarios whose banners break through
# focus-assist / quiet-hours / most fullscreen suppression (QUNS_BUSY et al),
# where plain reminders are silently folded into Action Center. The host also
# supplies $payload.audio directly so the sound node travels with the chosen
# scenario.
$scenario = ""
if ($payload.scenario -eq "urgent" -or $payload.scenario -eq "alarm" -or $payload.scenario -eq "reminder") {
    $scenario = ' scenario="' + $payload.scenario + '"'
}
$audio = if ($payload.audio) { $payload.audio } elseif (-not $payload.sound) { '<audio silent="true"/>' } else { '<audio loop="false"/>' }

# Toast schema order is visual -> audio -> actions; audio after actions makes
# Windows ignore the audio node (and can flag the content invalid), which used
# to pin the toast into silent reminder mode even when sound was requested.
$xml = '<toast' + $scenario + $launch + '>' + $visual + $audio + $actions + '</toast>'

$doc = New-Object Windows.Data.Xml.Dom.XmlDocument
$doc.LoadXml($xml)
$toast = [Windows.UI.Notifications.ToastNotification]::new($doc)
$toast.Group = "dsh-approval-float"
if ($payload.tag) { $toast.Tag = $payload.tag }
$notifier.Show($toast)
