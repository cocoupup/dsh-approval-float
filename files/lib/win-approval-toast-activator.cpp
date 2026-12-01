#define UNICODE
#define _UNICODE
#define WIN32_LEAN_AND_MEAN
#define _WIN32_WINNT 0x0A00

#include <winsock2.h>
#include <windows.h>
#include <notificationactivationcallback.h>
#include <shellapi.h>
#include <ws2tcpip.h>

#include <algorithm>
#include <cstdint>
#include <cstdlib>
#include <new>
#include <string>

namespace {

constexpr wchar_t kAppUserModelId[] = L"dsh-approval-float";
constexpr wchar_t kProtocolPrefix[] = L"dsh-approval-float://";
constexpr int kDefaultIdleMs = 10 * 60 * 1000;

// Notification-specific CLSID. Keep in sync with APPROVAL_TOAST_CLSID in win-approval-toast.js.
const GUID kClsid = {
  0xc4a9e1d7,
  0x6f28,
  0x4b53,
  { 0x8a, 0x91, 0x3e, 0x7d, 0x0b, 0x5c, 0x2f, 0x64 }
};

std::wstring g_actionDir;
std::wstring g_logPath;
int g_channelPort = 0;
DWORD g_channelFailure = 0;
DWORD g_recordFailure = ERROR_ACCESS_DENIED;
UINT_PTR g_idleTimer = 0;
int g_idleMs = kDefaultIdleMs;
LONG64 g_sequence = 0;

std::string Utf8(const std::wstring& value) {
  if (value.empty()) return {};
  int size = WideCharToMultiByte(
      CP_UTF8, 0, value.data(), static_cast<int>(value.size()), nullptr, 0, nullptr, nullptr);
  if (size <= 0) return {};
  std::string result(static_cast<size_t>(size), '\0');
  WideCharToMultiByte(
      CP_UTF8, 0, value.data(), static_cast<int>(value.size()),
      &result[0], size, nullptr, nullptr);
  return result;
}

void Trace(const std::wstring& stage) {
  if (g_logPath.empty()) return;
  SYSTEMTIME now;
  GetSystemTime(&now);
  wchar_t timestamp[80] = {};
  swprintf_s(
      timestamp,
      L"%04u-%02u-%02uT%02u:%02u:%02u.%03uZ",
      now.wYear,
      now.wMonth,
      now.wDay,
      now.wHour,
      now.wMinute,
      now.wSecond,
      now.wMilliseconds);
  std::string line = std::string("native ") + Utf8(timestamp) + " stage=" + Utf8(stage) + "\r\n";
  HANDLE file = CreateFileW(
      g_logPath.c_str(),
      FILE_APPEND_DATA,
      FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
      nullptr,
      OPEN_ALWAYS,
      FILE_ATTRIBUTE_NORMAL,
      nullptr);
  if (file == INVALID_HANDLE_VALUE) return;
  DWORD written = 0;
  WriteFile(file, line.data(), static_cast<DWORD>(line.size()), &written, nullptr);
  CloseHandle(file);
}

std::wstring ActionName(const wchar_t* invokedArgs) {
  std::wstring value = invokedArgs == nullptr ? L"" : invokedArgs;
  size_t start = value.find(L"://");
  if (start == std::wstring::npos) return L"";
  start += 3;
  size_t end = value.find_first_of(L"?&", start);
  return value.substr(start, end == std::wstring::npos ? std::wstring::npos : end - start);
}

std::wstring FindInput(
    const NOTIFICATION_USER_INPUT_DATA* data,
    ULONG count,
    const wchar_t* wanted) {
  if (data == nullptr) return L"";
  for (ULONG i = 0; i < count; ++i) {
    if (data[i].Key != nullptr && data[i].Value != nullptr
        && lstrcmpW(data[i].Key, wanted) == 0) {
      return data[i].Value;
    }
  }
  return L"";
}

std::string UrlEncode(const std::wstring& value) {
  static constexpr char hex[] = "0123456789ABCDEF";
  std::string source = Utf8(value);
  std::string result;
  result.reserve(source.size() * 3);
  for (unsigned char ch : source) {
    bool unreserved =
        (ch >= 'a' && ch <= 'z')
        || (ch >= 'A' && ch <= 'Z')
        || (ch >= '0' && ch <= '9')
        || ch == '-' || ch == '_' || ch == '.' || ch == '~';
    if (unreserved) {
      result.push_back(static_cast<char>(ch));
    } else {
      result.push_back('%');
      result.push_back(hex[ch >> 4]);
      result.push_back(hex[ch & 0x0F]);
    }
  }
  return result;
}

std::wstring SendUri(const wchar_t* invokedArgs, const NOTIFICATION_USER_INPUT_DATA* data, ULONG count) {
  std::wstring value = invokedArgs == nullptr ? L"" : invokedArgs;
  if (value.empty()) return L"";
  if (value.rfind(kProtocolPrefix, 0) != 0) {
    value = std::wstring(kProtocolPrefix) + value;
  }
  if (value.find(L"://send?") != std::wstring::npos) {
    std::wstring message = FindInput(data, count, L"message");
    if (!message.empty()) {
      value += value.find(L'?') == std::wstring::npos ? L"?text=" : L"&text=";
      std::string encoded = UrlEncode(message);
      value.append(encoded.begin(), encoded.end());
    }
  }
  return value;
}

void ResetIdleTimer() {
  if (g_idleTimer != 0) {
    KillTimer(nullptr, g_idleTimer);
  }
  g_idleTimer = SetTimer(nullptr, 0, static_cast<UINT>(g_idleMs), nullptr);
}

std::wstring IntegrityLevel() {
  HANDLE token = nullptr;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) {
    return L"token-open-failed";
  }
  DWORD size = 0;
  GetTokenInformation(token, TokenIntegrityLevel, nullptr, 0, &size);
  if (size == 0) {
    CloseHandle(token);
    return L"token-size-failed";
  }
  std::string buffer(size, '\0');
  if (!GetTokenInformation(
          token, TokenIntegrityLevel, &buffer[0], size, &size)) {
    CloseHandle(token);
    return L"token-info-failed";
  }
  CloseHandle(token);
  auto* label = reinterpret_cast<TOKEN_MANDATORY_LABEL*>(&buffer[0]);
  DWORD* rid = GetSidSubAuthority(
      label->Label.Sid,
      static_cast<DWORD>(*GetSidSubAuthorityCount(label->Label.Sid) - 1));
  return std::to_wstring(rid == nullptr ? 0 : *rid);
}

std::wstring TokenMode() {
  HANDLE token = nullptr;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) {
    return L"token-open-failed";
  }
  DWORD appContainer = 0;
  DWORD returned = 0;
  BOOL ok = GetTokenInformation(
      token,
      TokenIsAppContainer,
      &appContainer,
      sizeof(appContainer),
      &returned);
  CloseHandle(token);
  if (!ok) return L"app-container-query-failed";
  return appContainer ? L"app-container" : L"normal";
}

std::wstring ThreadImpersonation() {
  HANDLE token = nullptr;
  if (!OpenThreadToken(GetCurrentThread(), TOKEN_QUERY, FALSE, &token)) {
    return GetLastError() == ERROR_NO_TOKEN ? L"none" : L"query-failed";
  }
  CloseHandle(token);
  return L"present";
}

bool RecordAction(
    const wchar_t* invokedArgs,
    const NOTIFICATION_USER_INPUT_DATA* data,
    ULONG count,
    std::wstring* error) {
  if (g_actionDir.empty()) {
    *error = L"action directory is empty";
    return false;
  }
  std::wstring uri = SendUri(invokedArgs, data, count);
  if (uri.empty()) {
    *error = L"activation URI is empty";
    return false;
  }
  if (g_channelPort > 0) {
    SOCKET channel = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (channel != INVALID_SOCKET) {
      sockaddr_in address = {};
      address.sin_family = AF_INET;
      address.sin_port = htons(static_cast<u_short>(g_channelPort));
      address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
      int connected = connect(
          channel,
          reinterpret_cast<const sockaddr*>(&address),
          sizeof(address));
      if (connected == 0) {
        std::string body = Utf8(uri);
        int sent = send(
            channel,
            body.data(),
            static_cast<int>(body.size()),
            0);
        shutdown(channel, SD_SEND);
        closesocket(channel);
        if (sent == static_cast<int>(body.size())) {
          ResetIdleTimer();
          return true;
        }
        g_channelFailure = static_cast<DWORD>(WSAGetLastError());
      } else {
        g_channelFailure = static_cast<DWORD>(WSAGetLastError());
        closesocket(channel);
      }
    } else {
      g_channelFailure = static_cast<DWORD>(WSAGetLastError());
    }
  }
  if (!CreateDirectoryW(g_actionDir.c_str(), nullptr)
      && GetLastError() != ERROR_ALREADY_EXISTS) {
    *error = L"CreateDirectory failed";
    return false;
  }

  std::wstring name =
      std::to_wstring(GetTickCount64())
      + L"-"
      + std::to_wstring(InterlockedIncrement64(&g_sequence))
      + L".txt";
  std::wstring path = g_actionDir + L"\\" + name;
  std::string body = Utf8(uri);
  HANDLE file = CreateFileW(
      path.c_str(),
      GENERIC_WRITE,
      0,
      nullptr,
      CREATE_NEW,
      FILE_ATTRIBUTE_NORMAL,
      nullptr);
  if (file == INVALID_HANDLE_VALUE) {
    g_recordFailure = GetLastError();
    *error = L"CreateFile failed error=" + std::to_wstring(g_recordFailure)
        + L" path=" + path;
    return false;
  }
  DWORD written = 0;
  BOOL ok = WriteFile(file, body.data(), static_cast<DWORD>(body.size()), &written, nullptr);
  CloseHandle(file);
  if (!ok || written != body.size()) {
    DeleteFileW(path.c_str());
    *error = L"WriteFile failed";
    return false;
  }
  ResetIdleTimer();
  return true;
}

class Callback final : public INotificationActivationCallback {
 public:
  Callback() : refs_(1) {}

  HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** object) override {
    if (object == nullptr) return E_POINTER;
    *object = nullptr;
    if (riid == IID_IUnknown || riid == IID_INotificationActivationCallback) {
      *object = static_cast<INotificationActivationCallback*>(this);
      AddRef();
      return S_OK;
    }
    return E_NOINTERFACE;
  }

  ULONG STDMETHODCALLTYPE AddRef() override {
    return static_cast<ULONG>(InterlockedIncrement(&refs_));
  }

  ULONG STDMETHODCALLTYPE Release() override {
    ULONG refs = static_cast<ULONG>(InterlockedDecrement(&refs_));
    if (refs == 0) delete this;
    return refs;
  }

  HRESULT STDMETHODCALLTYPE Activate(
      LPCWSTR appUserModelId,
      LPCWSTR invokedArgs,
      const NOTIFICATION_USER_INPUT_DATA* data,
      ULONG count) override {
    Trace(L"activate");
    g_channelFailure = 0;
    g_recordFailure = ERROR_ACCESS_DENIED;
    Trace(L"thread-token=" + ThreadImpersonation());
    HRESULT revert = CoRevertToSelf();
    Trace(L"revert-to-self hr=" + std::to_wstring(static_cast<unsigned long>(revert)));
    std::wstring message = FindInput(data, count, L"message");
    Trace(
        L"received action=" + ActionName(invokedArgs)
        + L" inputs=" + std::to_wstring(count)
        + L" messageLength=" + std::to_wstring(message.size()));
    std::wstring error;
    if (!RecordAction(invokedArgs, data, count, &error)) {
      Trace(L"record-failed " + error);
      DWORD failure = g_channelFailure != 0 ? g_channelFailure : g_recordFailure;
      return HRESULT_FROM_WIN32(failure);
    }
    Trace(L"recorded");
    return S_OK;
  }

 private:
  LONG refs_;
};

class Factory final : public IClassFactory {
 public:
  Factory() : refs_(1) {}

  HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** object) override {
    if (object == nullptr) return E_POINTER;
    *object = nullptr;
    if (riid == IID_IUnknown || riid == IID_IClassFactory) {
      *object = static_cast<IClassFactory*>(this);
      AddRef();
      return S_OK;
    }
    return E_NOINTERFACE;
  }

  ULONG STDMETHODCALLTYPE AddRef() override {
    return static_cast<ULONG>(InterlockedIncrement(&refs_));
  }

  ULONG STDMETHODCALLTYPE Release() override {
    ULONG refs = static_cast<ULONG>(InterlockedDecrement(&refs_));
    if (refs == 0) delete this;
    return refs;
  }

  HRESULT STDMETHODCALLTYPE CreateInstance(
      IUnknown* outer,
      REFIID riid,
      void** object) override {
    Trace(L"create-instance");
    if (object == nullptr) return E_POINTER;
    *object = nullptr;
    if (outer != nullptr) return CLASS_E_NOAGGREGATION;
    Callback* callback = new (std::nothrow) Callback();
    if (callback == nullptr) return E_OUTOFMEMORY;
    HRESULT hr = callback->QueryInterface(riid, object);
    callback->Release();
    Trace(L"create-instance hr=" + std::to_wstring(static_cast<unsigned long>(hr)));
    return hr;
  }

  HRESULT STDMETHODCALLTYPE LockServer(BOOL lock) override {
    Trace(std::wstring(L"lock-server value=") + (lock ? L"true" : L"false"));
    return S_OK;
  }

 private:
  LONG refs_;
};

std::wstring ReadArgument(int argc, wchar_t** argv, const wchar_t* name) {
  for (int i = 1; i + 1 < argc; ++i) {
    if (lstrcmpiW(argv[i], name) == 0) return argv[i + 1];
  }
  return L"";
}

}  // namespace

int WINAPI wWinMain(HINSTANCE, HINSTANCE, PWSTR, int) {
  int argc = 0;
  wchar_t** argv = CommandLineToArgvW(GetCommandLineW(), &argc);
  if (argv == nullptr) return 2;

  g_actionDir = ReadArgument(argc, argv, L"-ActionDir");
  std::wstring channelPort = ReadArgument(argc, argv, L"-ChannelPort");
  g_channelPort = channelPort.empty() ? 0 : static_cast<int>(wcstoul(channelPort.c_str(), nullptr, 10));
  LocalFree(argv);
  if (g_actionDir.empty()) return 2;

  wchar_t modulePath[MAX_PATH] = {};
  DWORD moduleLength = GetModuleFileNameW(nullptr, modulePath, MAX_PATH);
  if (moduleLength > 0 && moduleLength < MAX_PATH) {
    std::wstring module(modulePath, moduleLength);
    size_t slash = module.find_last_of(L"\\/");
    g_logPath = slash == std::wstring::npos
        ? L"activator-native.log"
        : module.substr(0, slash) + L"\\activator-native.log";
  }
  Trace(L"main-start");
  Trace(L"integrity=" + IntegrityLevel());
  Trace(L"token-mode=" + TokenMode());

  if (g_channelPort > 0) {
    WSADATA winsock = {};
    int startup = WSAStartup(MAKEWORD(2, 2), &winsock);
    Trace(L"wsa-startup result=" + std::to_wstring(startup));
  }

  HRESULT hr = OleInitialize(nullptr);
  Trace(L"ole-initialize hr=" + std::to_wstring(static_cast<unsigned long>(hr)));
  if (FAILED(hr)) return 5;

  hr = CoInitializeSecurity(
      nullptr,
      -1,
      nullptr,
      nullptr,
      RPC_C_AUTHN_LEVEL_DEFAULT,
      RPC_C_IMP_LEVEL_IMPERSONATE,
      nullptr,
      EOAC_NONE,
      nullptr);
  Trace(L"co-initialize-security hr=" + std::to_wstring(static_cast<unsigned long>(hr)));

  Factory* factory = new (std::nothrow) Factory();
  if (factory == nullptr) {
    OleUninitialize();
    return 6;
  }

  DWORD cookie = 0;
  hr = CoRegisterClassObject(
      kClsid,
      factory,
      CLSCTX_LOCAL_SERVER,
      REGCLS_MULTIPLEUSE,
      &cookie);
  Trace(
      L"register-class hr=" + std::to_wstring(static_cast<unsigned long>(hr))
      + L" cookie=" + std::to_wstring(cookie));
  if (FAILED(hr)) {
    factory->Release();
    OleUninitialize();
    return 3;
  }

  ResetIdleTimer();
  MSG message = {};
  BOOL result = 0;
  while ((result = GetMessageW(&message, nullptr, 0, 0)) > 0) {
    if (message.hwnd == nullptr && message.message == WM_TIMER) {
      break;
    }
    TranslateMessage(&message);
    DispatchMessageW(&message);
  }

  if (g_idleTimer != 0) KillTimer(nullptr, g_idleTimer);
  CoRevokeClassObject(cookie);
  factory->Release();
  OleUninitialize();
  Trace(L"server-exit");
  return result < 0 ? 7 : 0;
}
