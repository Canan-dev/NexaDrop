const { execFile } = require('node:child_process');
const os = require('node:os');

const RULE_NAME = 'NexaDrop High-Speed TCP 55443';
const WEB_RULE_NAME = 'NexaDrop Web & Radar Port 3000';

function runExec(cmd, args, timeout = 10000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, windowsHide: true }, (error, stdout, stderr) => {
      resolve({
        ok: !error,
        stdout: String(stdout || '').trim(),
        stderr: String(stderr || '').trim(),
        error: error ? error.message : null
      });
    });
  });
}

async function checkFirewallRule(port = 55443, webPort = 3000) {
  if (os.platform() !== 'win32') {
    return { supported: false, enabled: true, message: 'Firewall rule helper is Windows-only.' };
  }
  const [tcpRes, webRes] = await Promise.all([
    runExec('netsh', ['advfirewall', 'firewall', 'show', 'rule', `name=${RULE_NAME}`]),
    runExec('netsh', ['advfirewall', 'firewall', 'show', 'rule', `name=${WEB_RULE_NAME}`])
  ]);
  const tcpEnabled = tcpRes.ok && tcpRes.stdout.includes(String(port));
  const webEnabled = webRes.ok && webRes.stdout.includes(String(webPort));
  const enabled = tcpEnabled && webEnabled;
  return {
    supported: true,
    enabled,
    tcpEnabled,
    webEnabled,
    ruleName: `${WEB_RULE_NAME}, ${RULE_NAME}`,
    port,
    webPort,
    message: enabled
      ? `Inbound TCP ports ${webPort} and ${port} are open.`
      : `Allow ports ${webPort} (radar/web) & ${port} (TCP stream) in Windows Firewall.`
  };
}

async function addFirewallRule(port = 55443, webPort = 3000) {
  if (os.platform() !== 'win32') {
    return { ok: false, message: 'Firewall rule helper is Windows-only.' };
  }
  const [webRes, tcpRes] = await Promise.all([
    runExec('netsh', [
      'advfirewall',
      'firewall',
      'add',
      'rule',
      `name=${WEB_RULE_NAME}`,
      'dir=in',
      'action=allow',
      'protocol=TCP',
      `localport=${webPort}`,
      'profile=private,domain'
    ]),
    runExec('netsh', [
      'advfirewall',
      'firewall',
      'add',
      'rule',
      `name=${RULE_NAME}`,
      'dir=in',
      'action=allow',
      'protocol=TCP',
      `localport=${port}`,
      'profile=private,domain'
    ])
  ]);
  if (webRes.ok && tcpRes.ok) {
    return { ok: true, enabled: true, message: `Firewall rules added for TCP ports ${webPort} and ${port}.` };
  }
  const combined = `${webRes.stdout} ${webRes.stderr} ${webRes.error} ${tcpRes.stdout} ${tcpRes.stderr} ${tcpRes.error}`;
  return {
    ok: false,
    enabled: false,
    needsAdmin: /elevation|administrator|access is denied/i.test(combined),
    message: `Administrator permission required to add Windows Firewall rules for ports ${webPort} and ${port}. Run NexaDrop as Administrator once.`
  };
}

async function getHotspotStatus() {
  if (os.platform() !== 'win32') {
    return { supported: false, active: false, message: 'Wi-Fi Direct / Mobile Hotspot control is Windows-only.' };
  }
  const psScript = `
    try {
      Add-Type -AssemblyName System.Runtime.WindowsRuntime
      $connectionProfile = [Windows.Networking.Connectivity.NetworkInformation,Windows.Networking.Connectivity,ContentType=WindowsRuntime]::GetInternetConnectionProfile()
      if ($null -eq $connectionProfile) { Write-Output 'STATE:NO_PROFILE'; exit 0 }
      $mgr = [Windows.Networking.NetworkOperators.NetworkOperatorTetheringManager,Windows.Networking.NetworkOperators,ContentType=WindowsRuntime]::CreateFromConnectionProfile($connectionProfile)
      $state = $mgr.TetheringOperationalState
      $cfg = $mgr.GetCurrentAccessPointConfiguration()
      Write-Output "STATE:$state|SSID:$($cfg.Ssid)"
    } catch {
      Write-Output "STATE:UNSUPPORTED|$($_.Exception.Message)"
    }
  `;
  const res = await runExec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], 12000);
  const out = res.stdout || '';
  if (out.includes('STATE:On')) {
    const ssidMatch = out.match(/SSID:([^\r\n|]+)/);
    return {
      supported: true,
      active: true,
      ssid: ssidMatch ? ssidMatch[1] : 'NexaDrop Hotspot',
      message: 'Windows Mobile Hotspot / Wi-Fi Direct is active.'
    };
  }
  if (out.includes('STATE:Off')) {
    return {
      supported: true,
      active: false,
      message: 'Windows Mobile Hotspot is ready to start.'
    };
  }
  return {
    supported: false,
    active: false,
    message: 'No active internet profile or Wi-Fi Direct adapter detected.'
  };
}

async function setHotspotEnabled(enable) {
  if (os.platform() !== 'win32') {
    return { ok: false, message: 'Wi-Fi Direct / Mobile Hotspot control is Windows-only.' };
  }
  const method = enable ? 'StartTetheringAsync' : 'StopTetheringAsync';
  const psScript = `
    try {
      $connectionProfile = [Windows.Networking.Connectivity.NetworkInformation,Windows.Networking.Connectivity,ContentType=WindowsRuntime]::GetInternetConnectionProfile()
      if ($null -eq $connectionProfile) { Write-Output 'ERR:No internet connection profile'; exit 1 }
      $mgr = [Windows.Networking.NetworkOperators.NetworkOperatorTetheringManager,Windows.Networking.NetworkOperators,ContentType=WindowsRuntime]::CreateFromConnectionProfile($connectionProfile)
      $op = $mgr.${method}()
      Write-Output "OK:$($op.Status)"
    } catch {
      Write-Output "ERR:$($_.Exception.Message)"
      exit 1
    }
  `;
  const res = await runExec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], 15000);
  if (res.ok && res.stdout.includes('OK:')) {
    return {
      ok: true,
      active: Boolean(enable),
      message: enable ? 'Mobile Hotspot / Wi-Fi Direct started.' : 'Mobile Hotspot stopped.'
    };
  }
  return {
    ok: false,
    message: 'Unable to toggle Mobile Hotspot automatically. You can enable it in Windows Settings → Network & internet → Mobile hotspot.'
  };
}

module.exports = {
  RULE_NAME,
  checkFirewallRule,
  addFirewallRule,
  getHotspotStatus,
  setHotspotEnabled
};
