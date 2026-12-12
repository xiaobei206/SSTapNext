'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { buildTunConfig } = require('./tun-config.cjs');
const { TrafficMonitor, createClashApiEndpoint } = require('./singbox-traffic.cjs');
const { getEnabledSstapRuleSets } = require('./sstap-rule-library.cjs');

function delay(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function renameWithRetry(source, target) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await fs.rename(source, target);
      return;
    } catch (error) {
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(error?.code) || attempt === 4) throw error;
      await delay(50 * (attempt + 1));
    }
  }
}

async function writeFileAtomic(targetPath, content, options = {}) {
  const tempPath = `${targetPath}.${crypto.randomUUID()}.tmp`;
  await fs.writeFile(tempPath, content, { encoding: 'utf8', ...options, flag: 'wx' });
  try {
    await renameWithRetry(tempPath, targetPath);
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

function relatedAdaptersOf(inspection) {
  if (Array.isArray(inspection)) return inspection;
  if (Array.isArray(inspection?.relatedAdapters)) return inspection.relatedAdapters;
  return inspection?.relatedAdapters ? [inspection.relatedAdapters] : [];
}

function allRelatedAdaptersInactive(inspection) {
  return relatedAdaptersOf(inspection).every((adapter) => {
    const status = String(adapter?.status || '').replace(/\s+/g, '').toLowerCase();
    const addresses = Array.isArray(adapter?.addresses) ? adapter.addresses : null;
    return ['down', 'disconnected', 'notpresent'].includes(status)
      && addresses !== null && addresses.length === 0
      && adapter?.operationallyActive !== true
      && !adapter?.inspectionError;
  });
}

function captureProcess(executable, args, options = {}) {
  const spawnImpl = options.spawnImpl || spawn;
  const timeoutMs = options.timeoutMs || 20000;
  return new Promise((resolve, reject) => {
    const child = spawnImpl(executable, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch { /* process may already be closed */ }
      const error = new Error(`管理员 Agent 启动脚本超时（${timeoutMs} ms）`);
      error.code = 'SSTAP_LAUNCH_TIMEOUT';
      reject(error);
    }, timeoutMs);
    child.stdout?.on('data', (chunk) => { stdout = (stdout + chunk.toString('utf8')).slice(-64 * 1024); });
    child.stderr?.on('data', (chunk) => { stderr = (stderr + chunk.toString('utf8')).slice(-64 * 1024); });
    child.once('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) reject(new Error((stderr || stdout || `PowerShell 退出代码 ${code}`).trim()));
      else resolve({ stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });
}

class TunController {
  constructor(options) {
    if (!options || typeof options.getAgentPath !== 'function' || typeof options.getCorePath !== 'function' || typeof options.getUserDataPath !== 'function' || typeof options.getLauncherPath !== 'function') {
      throw new TypeError('TunController 缺少 Agent、核心、会话目录或启动脚本提供器');
    }
    this.getAgentPath = options.getAgentPath;
    this.getCorePath = options.getCorePath;
    this.getUserDataPath = options.getUserDataPath;
    this.getLauncherPath = options.getLauncherPath;
    this.spawnImpl = options.spawnImpl || spawn;
    this.onTraffic = options.onTraffic || (() => {});
    this.powershellPath = options.powershellPath || 'powershell.exe';
    this.inspectAdapter = options.inspectAdapter || (async (adapterId, processId) => {
      const normalizedId = String(adapterId || '').replace(/[{}]/g, '');
      const requestedPid = Number(processId);
      if (!/^[0-9a-f-]{36}$/i.test(normalizedId) || !Number.isSafeInteger(requestedPid) || requestedPid <= 0) {
        throw new Error('历史网卡 GUID 或 sing-box PID 无效，不能自动解除 TUN 清理锁。');
      }

      const script = [
        "$ErrorActionPreference = 'Stop'",
        "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
        "$requested = [guid]'" + normalizedId + "'",
        "$requestedPid = " + requestedPid,
        "try {",
        "  $allAdapters = @(Get-NetAdapter -IncludeHidden -ErrorAction Stop)",
        "  $foundAdapters = @($allAdapters | Where-Object { try { ([guid]$_.InterfaceGuid).ToString('D') -eq $requested.ToString('D') } catch { $false } })",
        "  $relatedAdapters = @($allAdapters | Where-Object { ([string]$_.Name -ieq 'SSTap Next') -or ([string]$_.InterfaceDescription -like 'sing-tun Tunnel*') } | ForEach-Object { $candidate = $_; $candidateAddresses = @(Get-NetIPAddress -InterfaceIndex $candidate.ifIndex -ErrorAction SilentlyContinue | ForEach-Object { [string]$_.IPAddress } | Where-Object { $_ }); [ordered]@{ name = [string]$candidate.Name; description = [string]$candidate.InterfaceDescription; id = ([guid]$candidate.InterfaceGuid).ToString('B'); status = [string]$candidate.Status; addresses = $candidateAddresses } })",
        "  $agentProcessCheckComplete = $true; $activeAgentProcessCount = -1",
        "  try { $activeAgentProcessCount = @(Get-CimInstance Win32_Process -Filter \"Name='SstapNext.Agent.exe'\" -ErrorAction Stop).Count } catch { $agentProcessCheckComplete = $false }",
        "  $processCheckComplete = $true; $singBoxProcessRunning = $false; $processName = $null",
        "  try { $targetProcess = Get-Process -Id $requestedPid -ErrorAction Stop; $processName = [string]$targetProcess.ProcessName; $singBoxProcessRunning = ($processName -ieq 'sing-box') } catch { if ($_.CategoryInfo.Category -ne 'ObjectNotFound') { $processCheckComplete = $false } }",
        "  if ($foundAdapters.Count -ne 1) { [ordered]@{ found = $false; inspectionComplete = $true; matchCount = $foundAdapters.Count; relatedAdapters = $relatedAdapters; processId = $requestedPid; processCheckComplete = $processCheckComplete; singBoxProcessRunning = $singBoxProcessRunning; processName = $processName; agentProcessCheckComplete = $agentProcessCheckComplete; activeAgentProcessCount = $activeAgentProcessCount; otherAgentProcessCheckComplete = $agentProcessCheckComplete; otherAgentProcessCount = $activeAgentProcessCount; inspectionError = 'Get-NetAdapter 未能唯一定位历史 GUID' } | ConvertTo-Json -Compress -Depth 6; exit 0 }",
        "  $adapter = $foundAdapters[0]",
        "  $addresses = @(Get-NetIPAddress -InterfaceIndex $adapter.ifIndex -ErrorAction SilentlyContinue | ForEach-Object { [string]$_.IPAddress } | Where-Object { $_ })",
        "  $rawStatus = [string]$adapter.Status",
        "  $status = if ($rawStatus -in @('Down','Disconnected')) { 'Down' } else { $rawStatus }",
        "  $active = ($status -eq 'Up') -or ($addresses -contains '172.19.0.1')",
        "  [ordered]@{ found = $true; inspectionComplete = $true; matchCount = 1; name = [string]$adapter.Name; description = [string]$adapter.InterfaceDescription; id = ([guid]$adapter.InterfaceGuid).ToString('B'); status = $status; rawStatus = $rawStatus; addresses = $addresses; relatedAdapters = $relatedAdapters; processId = $requestedPid; processCheckComplete = $processCheckComplete; singBoxProcessRunning = $singBoxProcessRunning; processName = $processName; agentProcessCheckComplete = $agentProcessCheckComplete; activeAgentProcessCount = $activeAgentProcessCount; otherAgentProcessCheckComplete = $agentProcessCheckComplete; otherAgentProcessCount = $activeAgentProcessCount; expectedTunAddress = '172.19.0.1'; operationallyActive = $active } | ConvertTo-Json -Compress -Depth 6",
        "} catch { [ordered]@{ found = $false; inspectionComplete = $false; inspectionError = $_.Exception.Message } | ConvertTo-Json -Compress -Depth 6; exit 0 }"
      ].join('; ');

      const confirmsAbsent = (inspection) => inspection?.found === false
        && inspection.inspectionComplete === true
        && inspection.matchCount === 0
        && allRelatedAdaptersInactive(inspection)
        && inspection.processCheckComplete === true
        && inspection.singBoxProcessRunning === false
        && inspection.agentProcessCheckComplete === true
        && inspection.activeAgentProcessCount === 0;

      let powershellInspection = null;
      let powershellFailure = null;
      try {
        const result = await captureProcess(this.powershellPath, [
          '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script,
        ], { spawnImpl: this.spawnImpl, timeoutMs: 12000 });
        const output = result.stdout.replace(/^\uFEFF/, '').trim().split(/\r?\n/).filter(Boolean).at(-1);
        powershellInspection = JSON.parse(output || 'null');
        if (powershellInspection?.found === true
          && powershellInspection.processCheckComplete === true
          && powershellInspection.singBoxProcessRunning === false
          && powershellInspection.agentProcessCheckComplete === true
          && powershellInspection.activeAgentProcessCount === 0) return powershellInspection;
        powershellFailure = powershellInspection?.inspectionError || JSON.stringify(powershellInspection);
      } catch (error) {
        powershellFailure = String(error.message || error);
      }

      const agentPath = this.getAgentPath();
      if (!agentPath) throw new Error('PowerShell 核验结果：' + powershellFailure + '；无法定位备用 Agent。');
      let agentInspection = null;
      let agentFailure = null;
      try {
        const result = await captureProcess(agentPath, [
          '--tun-inspect-adapter', '--id', '{' + normalizedId + '}', '--pid', String(requestedPid),
        ], { spawnImpl: this.spawnImpl, timeoutMs: 10000 });
        const output = result.stdout.replace(/^\uFEFF/, '').trim().split(/\r?\n/).filter(Boolean).at(-1);
        agentInspection = JSON.parse(output || 'null');
        if (agentInspection?.found === true
          && agentInspection.processCheckComplete === true
          && agentInspection.singBoxProcessRunning === false
          && agentInspection.otherAgentProcessCheckComplete === true
          && agentInspection.otherAgentProcessCount === 0) return agentInspection;
        agentFailure = agentInspection?.error || agentInspection?.inspectionError || JSON.stringify(agentInspection);
      } catch (error) {
        agentFailure = String(error.message || error);
      }

      if (confirmsAbsent(powershellInspection) && confirmsAbsent(agentInspection)) {
        return {
          found: false, absent: true, inspectionComplete: true, matchCount: 0, relatedAdapters: [...relatedAdaptersOf(powershellInspection), ...relatedAdaptersOf(agentInspection)],
          agentProcessCheckComplete: true, activeAgentProcessCount: 0,
          otherAgentProcessCheckComplete: true, otherAgentProcessCount: 0,
          id: '{' + normalizedId + '}', processId: requestedPid,
          processCheckComplete: true, singBoxProcessRunning: false,
          expectedTunAddress: '172.19.0.1', operationallyActive: false,
          verificationSources: ['PowerShell Get-NetAdapter -IncludeHidden', '.NET NetworkInterface.GetAllNetworkInterfaces'],
        };
      }

      throw new Error('PowerShell 核验失败：' + String(powershellFailure || '无结果')
        + '；Agent 备用核验失败：' + String(agentFailure || '无结果'));
    });
    this.onEvent = options.onEvent || (() => {});
    this.session = null;
    this.startPromise = null;
    this.startNodeId = null;
    this.startMode = null;
    this.stopPromise = null;
    this.recoveryPromise = null;
    this.lastStatus = { status: 'disconnected', connected: false, lastError: null };
  }

  _publish(status) {
    this.lastStatus = { ...status };
    try { this.onEvent(this.getStatus()); } catch { /* UI listeners must not stop network cleanup. */ }
  }

  _updateSessionStatus(session, patch) {
    if (!session) return this.getStatus();
    session.agentStatus = {
      ...session.agentStatus,
      ...patch,
      updatedAt: patch.updatedAt || new Date().toISOString(),
    };
    const status = this.session === session
      ? this.getStatus()
      : {
        ...this.lastStatus,
        ...session.agentStatus,
        nodeId: session.node.id,
        nodeName: session.node.name,
        mode: session.mode,
        interfaceName: session.interfaceName || 'SSTap Next',
        logPath: session.logPath,
      };
    this._publish(status);
    return status;
  }

  getStatus() {
    if (!this.session) return structuredClone(this.lastStatus);
    return {
      ...this.session.agentStatus,
      sessionId: this.session.sessionId,
      startedAt: this.session.startedAt || this.session.agentStatus.startedAt || null,
      connected: this.session.agentStatus.status === 'running',
      nodeId: this.session.node.id,
      nodeName: this.session.node.name,
      server: this.session.node.server,
      serverPort: this.session.node.server_port,
      mode: this.session.mode,
      interfaceName: 'SSTap Next',
      logPath: this.session.logPath,
      sessionDirectory: this.session.directory,
    };
  }

  isRuleLibraryMutationLocked() {
    const status = this.getStatus().status;
    // A pending recovery/start/stop may not have published its first status yet.
    // Any retained session or in-flight transition means rule files must not rotate.
    return Boolean(this.session || this.startPromise || this.stopPromise || this.recoveryPromise)
      || ['requested', 'awaiting_uac', 'starting', 'running', 'stopping', 'cleanup_error'].includes(status);
  }

  async _readAgentStatus(session) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const data = JSON.parse(await fs.readFile(session.statusPath, 'utf8'));
        if (data.sessionId !== session.sessionId) throw new Error('Agent 状态文件 Session ID 不匹配');
        session.agentStatus = data;
        this._publish(this.getStatus());
        return data;
      } catch (error) {
        if (error?.code === 'ENOENT') return null;
        const transient = ['EBUSY', 'EPERM', 'EACCES'].includes(error?.code) || error instanceof SyntaxError;
        if (transient && attempt < 2) { await delay(80 * (attempt + 1)); continue; }
        throw error;
      }
    }
    return null;
  }

  async _writeHeartbeat(session) {
    await writeFileAtomic(session.heartbeatPath, `${new Date().toISOString()}\n`);
  }

  _startHeartbeat(session) {
    this._stopHeartbeat(session);
    session.heartbeatTimer = setInterval(() => {
      this._writeHeartbeat(session).catch((error) => {
        session.heartbeatError = String(error.message || error);
        this._updateSessionStatus(session, { lastError: `桌面端心跳写入失败：${session.heartbeatError}` });
      });
    }, 3000);
    session.heartbeatTimer.unref?.();
  }

  _stopHeartbeat(session) {
    if (session?.heartbeatTimer) clearInterval(session.heartbeatTimer);
    if (session) session.heartbeatTimer = null;
  }

  _startTrafficMonitor(session) {
    if (!session || session.trafficMonitor) return;
    try {
      session.trafficMonitor = new TrafficMonitor({
        endpoint: session.trafficEndpoint,
        sessionId: session.sessionId,
        mode: 'tun',
        nodeId: session.node.id,
        nodeName: session.node.name,
        startedAt: session.startedAt,
        onSample: this.onTraffic,
      });
      session.trafficMonitor.start();
    } catch (error) {
      try { this.onTraffic({ sessionId: session.sessionId, mode: 'tun', nodeId: session.node.id, status: 'unavailable', error: String(error.message || error), uploadBytes: 0, downloadBytes: 0, totalBytes: 0, uploadBps: 0, downloadBps: 0, final: false }); } catch { /* Ignore UI event failures. */ }
    }
  }

  async _stopTrafficMonitor(session, options = {}) {
    const monitor = session?.trafficMonitor;
    if (!monitor) return;
    session.trafficMonitor = null;
    await monitor.stop({ pollFinal: options.pollFinal !== false });
  }

  async connect(node, settings = {}) {
    if (!node || typeof node.id !== 'string') throw new Error('请先选择一个有效节点');
    const requestedMode = settings.mode || 'global';
    if (this.session?.agentStatus?.status === 'running') {
      if (this.session.node.id === node.id && this.session.mode === requestedMode) return this.getStatus();
      throw new Error('系统 TUN 已连接。请先断开，再切换节点或分流策略。');
    }
    if (this.startPromise) {
      if (this.startNodeId === node.id && this.startMode === requestedMode) return this.startPromise;
      throw new Error('另一个系统 TUN 会话正在启动；请等待完成或取消后再切换节点。');
    }
    if (this.session) throw new Error('检测到未完成清理的 TUN 会话；为防止重复路由，禁止再次连接。请检查状态和日志。');

    this.startNodeId = node.id;
    this.startMode = requestedMode;
    this.startPromise = (async () => {
      if (this.stopPromise) await this.stopPromise;
      await this.recoverStaleSessions();
      if (this.session) throw new Error('检测到未完成清理的 TUN 会话；为防止重复路由，禁止再次连接。');
      return this._connect(node, settings);
    })().finally(() => { this.startPromise = null; this.startNodeId = null; this.startMode = null; });
    return this.startPromise;
  }


  async _verifyInactiveAdapterForOldCleanupError(sessionDocument, status) {
    // Match only the historical post-exit Wintun false-positive. Any unconfirmed
    // process, different interface, changed GUID, or ambiguous diagnostic stays blocked.
    if (status?.corePid != null || status?.interfaceName !== 'SSTap Next'
      || (sessionDocument?.interfaceName && sessionDocument.interfaceName !== 'SSTap Next')) return null;

    const detail = String(status.lastError || '');
    const exitedProcess = detail.match(/sing-box PID\s+(\d+)\s+已退出/);
    const adapterId = detail.match(/\bId=\{?([0-9a-f-]{36})\}?/i);
    const reportedStatus = detail.match(/\bStatus=([A-Za-z]+)/);
    const reportedAddresses = detail.match(/\bAddresses=\[([^\]]*)\]/);
    if (!exitedProcess || !adapterId || reportedStatus?.[1] !== 'Down'
      || !reportedAddresses || reportedAddresses[1].trim() !== '') return null;

    const expectedId = '{' + adapterId[1] + '}';
    const exitedPid = Number(exitedProcess[1]);
    const current = await this.inspectAdapter(expectedId, exitedPid);
    const normalizedExpected = adapterId[1].replace(/-/g, '').toLowerCase();
    const normalizedCurrent = String(current?.id || '').replace(/[{}-]/g, '').toLowerCase();
    const relatedAdapters = relatedAdaptersOf(current);

    if (current?.absent === true) {
      const sources = Array.isArray(current.verificationSources) ? current.verificationSources : [];
      if (current.found !== false || current.inspectionComplete !== true
        || current.matchCount !== 0 || !allRelatedAdaptersInactive(current)
        || current.processCheckComplete !== true || current.singBoxProcessRunning !== false
        || current.agentProcessCheckComplete !== true || current.activeAgentProcessCount !== 0
        || current.otherAgentProcessCheckComplete !== true || current.otherAgentProcessCount !== 0
        || current.expectedTunAddress !== '172.19.0.1'
        || current.operationallyActive !== false
        || !sources.includes('PowerShell Get-NetAdapter -IncludeHidden')
        || !sources.includes('.NET NetworkInterface.GetAllNetworkInterfaces')) {
        throw new Error('网卡不存在判定未通过双重核验：' + JSON.stringify({
          found: current?.found, matchCount: current?.matchCount,
          relatedAdapters, processCheckComplete: current?.processCheckComplete,
          singBoxProcessRunning: current?.singBoxProcessRunning,
          agentProcessCheckComplete: current?.agentProcessCheckComplete, activeAgentProcessCount: current?.activeAgentProcessCount,
          otherAgentProcessCheckComplete: current?.otherAgentProcessCheckComplete, otherAgentProcessCount: current?.otherAgentProcessCount, verificationSources: sources,
        }));
      }
      return {
        exitedPid, adapterId: expectedId, adapterAbsent: true,
        adapterName: 'SSTap Next', adapterDescription: 'sing-tun Tunnel (历史接口已不存在)',
        status: 'Absent', addresses: [], rawStatus: 'Absent',
      };
    }

    if (!current || current.found !== true || current.ambiguous === true
      || current.inspectionError
      || current.processCheckComplete !== true || current.singBoxProcessRunning !== false
      || current.agentProcessCheckComplete !== true || current.activeAgentProcessCount !== 0
      || current.otherAgentProcessCheckComplete !== true || current.otherAgentProcessCount !== 0
      || current.name !== 'SSTap Next'
      || typeof current.description !== 'string'
      || !current.description.startsWith('sing-tun Tunnel')
      || normalizedCurrent !== normalizedExpected
      || !['Down', 'Disconnected'].includes(current.status)
      || !Array.isArray(current.addresses)
      || current.addresses.length !== 0
      || current.expectedTunAddress !== '172.19.0.1'
      || current.operationallyActive !== false
      || !allRelatedAdaptersInactive(current)) {
      throw new Error('实时网卡核验不满足安全恢复条件：' + JSON.stringify({
        found: current?.found, name: current?.name, description: current?.description,
        id: current?.id, status: current?.status, addresses: current?.addresses,
        processCheckComplete: current?.processCheckComplete,
        singBoxProcessRunning: current?.singBoxProcessRunning,
        agentProcessCheckComplete: current?.agentProcessCheckComplete, activeAgentProcessCount: current?.activeAgentProcessCount,
        otherAgentProcessCheckComplete: current?.otherAgentProcessCheckComplete, otherAgentProcessCount: current?.otherAgentProcessCount,
        relatedAdapters, operationallyActive: current?.operationallyActive,
        inspectionError: current?.inspectionError,
      }));
    }

    return {
      exitedPid, adapterId: current.id,
      adapterName: current.name, adapterDescription: current.description,
      status: current.status, addresses: current.addresses,
      rawStatus: current.rawStatus || current.status, adapterAbsent: false,
    };
  }

  async _verifyOrphanedRunningSession(status) {
    // A running status can survive an OS shutdown after the Agent has disappeared.
    // Never infer safety from the status file alone: require the existing dual-source
    // inspection to prove the core PID is gone and every SSTap Next TUN object is inactive.
    if (status?.status !== 'running' || status.interfaceName !== 'SSTap Next'
      || !Number.isSafeInteger(Number(status.corePid)) || Number(status.corePid) <= 0) return null;

    let inspection;
    try {
      inspection = await this.inspectAdapter('{00000000-0000-0000-0000-000000000000}', Number(status.corePid));
    } catch (error) {
      console.warn('[TUN-RECOVERY] 孤儿会话只读核验未确认死亡状态，将回退至 stop.signal 流程：' + String(error?.message || error));
      return null;
    }
    const sources = Array.isArray(inspection?.verificationSources) ? inspection.verificationSources : [];
    const relatedAdapters = relatedAdaptersOf(inspection);
    if (inspection?.found !== false || inspection?.absent !== true
      || inspection?.inspectionComplete !== true || inspection?.matchCount !== 0
      || inspection?.processCheckComplete !== true || inspection?.singBoxProcessRunning !== false
      || inspection?.agentProcessCheckComplete !== true || inspection?.activeAgentProcessCount !== 0
      || inspection?.otherAgentProcessCheckComplete !== true || inspection?.otherAgentProcessCount !== 0
      || inspection?.expectedTunAddress !== '172.19.0.1' || inspection?.operationallyActive !== false
      || !allRelatedAdaptersInactive(inspection)
      || !sources.includes('PowerShell Get-NetAdapter -IncludeHidden')
      || !sources.includes('.NET NetworkInterface.GetAllNetworkInterfaces')) {
      console.warn('[TUN-RECOVERY] 运行中孤儿会话未通过双重只读核验，保持启动锁：' + JSON.stringify({
        found: inspection?.found, absent: inspection?.absent, inspectionComplete: inspection?.inspectionComplete,
        matchCount: inspection?.matchCount, processCheckComplete: inspection?.processCheckComplete,
        singBoxProcessRunning: inspection?.singBoxProcessRunning,
        agentProcessCheckComplete: inspection?.agentProcessCheckComplete, activeAgentProcessCount: inspection?.activeAgentProcessCount,
        otherAgentProcessCheckComplete: inspection?.otherAgentProcessCheckComplete, otherAgentProcessCount: inspection?.otherAgentProcessCount, relatedAdapters,
        verificationSources: sources, inspectionError: inspection?.inspectionError,
      }));
      return null;
    }

    return {
      corePid: Number(status.corePid),
      relatedAdapters,
      verificationSources: sources,
    };
  }

  async recoverStaleSessions() {
    if (this.recoveryPromise) return this.recoveryPromise;
    this.recoveryPromise = (async () => {
      try {
      const runtimeRoot = path.join(this.getUserDataPath(), 'runtime');
      let entries;
      try { entries = await fs.readdir(runtimeRoot, { withFileTypes: true }); }
      catch (error) { if (error?.code === 'ENOENT') return; throw error; }
      for (const entry of entries) {
        if (!entry.isDirectory() || !/^tun-[a-f0-9]{32}$/i.test(entry.name)) continue;
        const directory = path.join(runtimeRoot, entry.name);
        const sessionPath = path.join(directory, 'session.json');
        const statusPath = path.join(directory, 'status.json');
        let sessionDocument = null;
        let status = null;
        try { sessionDocument = JSON.parse(await fs.readFile(sessionPath, 'utf8')); }
        catch (error) { if (error?.code !== 'ENOENT') throw new Error(`无法读取遗留 TUN 会话：${directory}（${error.message}）`); }
        try { status = JSON.parse(await fs.readFile(statusPath, 'utf8')); }
        catch (error) { if (error?.code !== 'ENOENT') throw new Error(`无法读取遗留 TUN 状态：${directory}（${error.message}）`); }

        if (!sessionDocument) {
          await fs.rm(directory, { recursive: true, force: true });
          continue;
        }
        const expectedId = entry.name.slice(4);
        if (sessionDocument.sessionId !== expectedId) throw new Error(`遗留 TUN 会话 ID 不匹配：${directory}；为避免误删文件，已停止自动恢复。`);
        if (!status) throw new Error(`遗留 TUN 会话没有状态文件：${directory}；请先检查系统是否残留“SSTap Next”网卡。`);
        if (status.sessionId !== expectedId) throw new Error(`遗留 TUN 状态 Session ID 不匹配：${directory}`);

        const terminal = new Set(['stopped', 'stopped_with_warning', 'error']);

        // Recover only the known OS-shutdown orphan shape. The old status is archived,
        // and release is allowed only after PowerShell + .NET both prove the old core
        // is gone and every SSTap Next sing-tun interface is NotPresent/Down with no IP.
        if (status.status === 'running' && status.interfaceName === 'SSTap Next') {
          const verifiedOrphan = await this._verifyOrphanedRunningSession(status);
          if (verifiedOrphan) {
            const legacyStatusPath = path.join(directory, 'status.orphaned-running-legacy.json');
            const originalStatus = await fs.readFile(statusPath, 'utf8');
            try {
              await fs.writeFile(legacyStatusPath, originalStatus, { encoding: 'utf8', flag: 'wx' });
            } catch (error) {
              if (error?.code !== 'EEXIST') throw error;
            }
            const recoveredAt = new Date().toISOString();
            status = {
              ...status,
              status: 'stopped_with_warning',
              corePid: null,
              updatedAt: recoveredAt,
              lastError: '已通过 PowerShell 与 .NET 双重只读核验确认旧 sing-box PID '
                + verifiedOrphan.corePid + ' 已退出，所有 SSTap Next sing-tun 接口均不存在或非活动且没有 IP 地址。'
                + '已归档旧 running 状态并解除孤儿会话锁；保留原始状态与日志，不删除网卡、驱动、路由或 DNS。',
            };
            await writeFileAtomic(statusPath, JSON.stringify(status, null, 2));
            await fs.writeFile(path.join(directory, '.verified-orphaned-running-recovered-0.3.18'), JSON.stringify({
              recoveredAt,
              source: verifiedOrphan.verificationSources,
              corePid: verifiedOrphan.corePid,
              relatedAdapters: verifiedOrphan.relatedAdapters,
            }, null, 2), 'utf8');
            console.warn('[TUN-RECOVERY] 已安全归档确认无活动资源的孤儿 TUN 会话：' + expectedId);
          }
        }

        if (!terminal.has(status.status)) {
          await writeFileAtomic(path.join(directory, 'stop.signal'), `${expectedId}\n`);
          // Agent shutdown can take 18s for the core plus 18s for adapter removal.
          // Keep a margin; reaching the deadline never releases the lock by itself.
          const deadline = Date.now() + 45000;
          while (Date.now() < deadline) {
            await delay(400);
            try { status = JSON.parse(await fs.readFile(statusPath, 'utf8')); }
            catch (error) {
              if (error?.code === 'ENOENT') break;
              if (['EBUSY', 'EPERM', 'EACCES'].includes(error?.code) || error instanceof SyntaxError) continue;
              throw error;
            }
            if (status.sessionId !== expectedId) throw new Error(`遗留 TUN 状态 Session ID 不匹配：${directory}`);
            if (terminal.has(status.status) || status.status === 'cleanup_error') break;
          }
        }
        if (status?.status === 'cleanup_error') {
          let verifiedInactiveAdapter = null;
          let verificationError = null;
          try {
            verifiedInactiveAdapter = await this._verifyInactiveAdapterForOldCleanupError(sessionDocument, status);
          } catch (error) {
            verificationError = String(error.message || error);
            console.warn(`[TUN-RECOVERY] 旧会话网卡只读核验失败，保持启动锁：${verificationError}`);
          }
          if (verifiedInactiveAdapter) {
            const legacyStatusPath = path.join(directory, 'status.cleanup_error-legacy.json');
            const originalStatus = await fs.readFile(statusPath, 'utf8');
            try {
              await fs.writeFile(legacyStatusPath, originalStatus, { encoding: 'utf8', flag: 'wx' });
            } catch (error) {
              if (error?.code !== 'EEXIST') throw error;
            }

            const recoveredAt = new Date().toISOString();
            const releaseSummary = verifiedInactiveAdapter.adapterAbsent
              ? '0.3.11 已通过 PowerShell 与 Agent 双重枚举确认历史接口 ' + verifiedInactiveAdapter.adapterId
                + ' 已不存在；所有可见的 SSTap/sing-tun 相关接口均为非活动状态且没有 IP 地址，历史 sing-box PID '
                + verifiedInactiveAdapter.exitedPid + ' 当前未运行。'
              : '0.3.11 已核实历史 sing-box PID ' + verifiedInactiveAdapter.exitedPid
                + ' 已退出；同一网卡 ' + verifiedInactiveAdapter.adapterId + ' 当前为 ' + verifiedInactiveAdapter.status
                + ' 且没有 IP 地址，所有可见的 SSTap/sing-tun 相关接口也均为非活动状态。';
            const recoveredStatus = {
              ...status, status: 'stopped_with_warning', corePid: null, updatedAt: recoveredAt,
              lastError: releaseSummary + ' 已解除旧清理锁；保留原始状态与日志，不删除网卡、驱动、路由或 DNS。',
            };
            await writeFileAtomic(statusPath, JSON.stringify(recoveredStatus, null, 2));
            status = recoveredStatus;

            const recoveryMarkerName = verifiedInactiveAdapter.adapterAbsent
              ? '.verified-absent-adapter-recovered-0.3.11'
              : '.verified-inactive-adapter-recovered-0.3.11';
            const recoveryMarker = path.join(directory, recoveryMarkerName);
            await fs.writeFile(recoveryMarker, JSON.stringify({
              recoveredAt, source: 'PowerShell Get-NetAdapter -IncludeHidden + .NET NetworkInterface enumeration; historical sing-box PID check',
              ...verifiedInactiveAdapter,
            }, null, 2), 'utf8');
            console.warn('[TUN-RECOVERY] 已确认历史 TUN 资源不存在或处于非活动状态并解除旧 cleanup_error 锁：'
              + verifiedInactiveAdapter.adapterId + '；原状态归档，日志保留。');
          } else {
            const legacyReviewMarker = path.join(directory, '.legacy-cleanup-review-0.3.2');
            const known031StopSignalFailure = status.corePid == null
              && status.interfaceName === 'SSTap Next'
              && String(status.lastError || '').includes('TUN 接口 SSTap Next 仍然存在');

            // 0.3.1 used CTRL_C_EVENT with a non-zero process-group id. Windows does
            // not deliver that event to the target group, so its Agent could force-kill
            // sing-box and leave a stale cleanup_error lock. Preserve old evidence and
            // let the 0.3.2 elevated Agent perform its normal adapter ownership guard.
            if (known031StopSignalFailure) {
              try {
                await fs.writeFile(legacyReviewMarker, `Reviewed by SSTap Next 0.3.2 at ${new Date().toISOString()}\\n`, { encoding: 'utf8', flag: 'wx' });
                console.warn(`[TUN-RECOVERY] 已隔离已知 0.3.1 停止信号遗留锁 ${expectedId}；原日志和状态均保留，后续由新版 Agent 复核接口。`);
              } catch (error) {
                if (error?.code !== 'EEXIST') throw error;
              }
              continue;
            }

            const reason = verificationError ? `；实时核验失败：${verificationError}` : '';
            throw new Error(`发现遗留 TUN 清理异常：${status.lastError || directory}。请勿再次启用系统代理，先检查日志${reason}。`);
          }
        }
        if (!status || !terminal.has(status.status)) {
          throw new Error(`遗留 TUN 会话在 45 秒内没有完成安全断开：${directory}。请先检查网卡和 Agent 日志。`);
        }
        for (const name of ['config.json', 'session.json', 'heartbeat.touch', 'stop.signal']) {
          await fs.rm(path.join(directory, name), { force: true }).catch(() => {});
        }
      }
      this._publish({ status: 'disconnected', connected: false, lastError: null });
      } catch (error) {
        this._publish({ status: 'cleanup_error', connected: false, lastError: String(error.message || error) });
        throw error;
      }
    })().finally(() => { this.recoveryPromise = null; });
    return this.recoveryPromise;
  }

  async _connect(node, settings) {
    const agentPath = this.getAgentPath();
    const corePath = this.getCorePath();
    const launcherPath = this.getLauncherPath();
    for (const [label, value] of [['SSTap Next Agent', agentPath], ['sing-box.exe', corePath], ['Start-Tun-Agent.ps1', launcherPath]]) {
      if (!value) throw new Error(`未找到 ${label}。请先完整构建/安装 Windows 运行组件。`);
    }
    const sessionId = crypto.randomBytes(16).toString('hex');
    const trafficEndpoint = await createClashApiEndpoint();
    const directory = path.join(this.getUserDataPath(), 'runtime', `tun-${sessionId}`);
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const session = {
      sessionId,
      directory,
      trafficEndpoint,
      trafficMonitor: null,
      startedAt: null,
      node: structuredClone(node),
      mode: settings.mode || 'global',
      configPath: path.join(directory, 'config.json'),
      statusPath: path.join(directory, 'status.json'),
      heartbeatPath: path.join(directory, 'heartbeat.touch'),
      stopPath: path.join(directory, 'stop.signal'),
      sessionPath: path.join(directory, 'session.json'),
      launchPath: path.join(directory, 'launch.json'),
      logPath: path.join(directory, 'sing-box.log'),
      cachePath: path.join(this.getUserDataPath(), 'cache', settings.dnsStrategy === 'prefer_ipv6'
        ? 'sing-box-cache-dual-ipv6.db'
        : settings.dnsStrategy === 'prefer_ipv4' ? 'sing-box-cache-dual-ipv4.db' : 'sing-box-cache-ipv4.db'),
      agentStatus: { sessionId, status: 'requested', updatedAt: new Date().toISOString(), lastError: null },
      heartbeatTimer: null,
    };
    this.session = session;
    this._publish({ ...session.agentStatus, nodeId: node.id, nodeName: node.name, mode: session.mode, interfaceName: 'SSTap Next', logPath: session.logPath });

    let agentLaunchAttempted = false;
    try {
      await fs.mkdir(path.dirname(session.cachePath), { recursive: true });
      const importedRuleSets = await getEnabledSstapRuleSets(this.getUserDataPath(), settings.enabledRuleIds || [], session.mode);
      const config = buildTunConfig(node, settings, { interfaceName: 'SSTap Next', logPath: session.logPath, cachePath: session.cachePath, importedRuleSets, clashApi: trafficEndpoint });
      const configText = JSON.stringify(config, null, 2);
      const configSha256 = crypto.createHash('sha256').update(configText, 'utf8').digest('hex');
      await fs.writeFile(session.configPath, configText, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      const document = {
        sessionId,
        configSha256,
        cachePath: session.cachePath,
        corePath,
        configPath: session.configPath,
        statusPath: session.statusPath,
        heartbeatPath: session.heartbeatPath,
        stopPath: session.stopPath,
        logPath: session.logPath,
        interfaceName: 'SSTap Next',
        mode: session.mode,
      };
      await fs.writeFile(session.sessionPath, JSON.stringify(document, null, 2), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      await this._writeHeartbeat(session);
      await fs.writeFile(session.statusPath, JSON.stringify(session.agentStatus), { encoding: 'utf8', flag: 'wx', mode: 0o600 });

      this._updateSessionStatus(session, { status: 'awaiting_uac', lastError: null });
      this._startHeartbeat(session);
      // A normal nonzero launcher exit (including UAC cancellation) means the
      // elevated Agent never started. A launcher timeout is ambiguous: the Agent may
      // already be running, so preserve the session lock and request a safe stop.
      try {
        await captureProcess(this.powershellPath, [
          '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
          '-File', launcherPath, '-AgentPath', agentPath, '-SessionPath', directory,
        ], { spawnImpl: this.spawnImpl, timeoutMs: 120000 });
        agentLaunchAttempted = true;
      } catch (launchError) {
        if (launchError?.code === 'SSTAP_LAUNCH_TIMEOUT') agentLaunchAttempted = true;
        throw launchError;
      }

      const deadline = Date.now() + 45000;
      while (Date.now() < deadline) {
        await delay(450);
        const status = await this._readAgentStatus(session);
        if (status?.status === 'running') {
          session.startedAt = status.updatedAt || new Date().toISOString();
          this._startTrafficMonitor(session);
          return this.getStatus();
        }
        if (status && ['error', 'cleanup_error', 'stopped', 'stopped_with_warning'].includes(status.status)) {
          throw new Error(status.lastError || `系统 TUN 未能启动，Agent 状态：${status.status}`);
        }
        if (status?.lastError) throw new Error(status.lastError);
      }
      throw new Error('等待管理员 Agent 启动 TUN 超时。请检查 UAC 是否被取消，以及 Agent 日志。');
    } catch (error) {
      this._stopHeartbeat(session);
      await this._stopTrafficMonitor(session).catch(() => {});
      if (agentLaunchAttempted) {
        try { await writeFileAtomic(session.stopPath, `${sessionId}\n`); } catch { /* Agent may not have started. */ }
      }
      // A stop request is only a request, not proof that the privileged Agent has exited.
      // Retain the session lock unless the Agent confirms a terminal state.
      const cleanupDeadline = Date.now() + (agentLaunchAttempted ? 45000 : 0);
      let finalStatus = null;
      while (agentLaunchAttempted && Date.now() < cleanupDeadline) {
        finalStatus = await this._readAgentStatus(session).catch(() => null);
        if (finalStatus && ['stopped', 'stopped_with_warning', 'error', 'cleanup_error'].includes(finalStatus.status)) break;
        await delay(350);
      }
      if (finalStatus?.status === 'cleanup_error') {
        this._publish({ ...finalStatus, nodeId: node.id, nodeName: node.name, mode: session.mode, logPath: session.logPath });
        throw new Error(`${error.message || error}；Agent 报告清理异常，请不要继续连接。日志：${session.logPath}`);
      }
      const confirmedInactive = !agentLaunchAttempted
        || (finalStatus && ['stopped', 'stopped_with_warning', 'error'].includes(finalStatus.status));
      if (confirmedInactive) {
        this.session = null;
        await fs.rm(directory, { recursive: true, force: true }).catch(() => {});
        this._publish({ status: 'error', connected: false, nodeId: node.id, nodeName: node.name, lastError: String(error.message || error) });
      } else {
        this._updateSessionStatus(session, {
          status: 'cleanup_error',
          connected: false,
          lastError: `${error.message || error}；管理员 Agent 未确认退出，已保留会话目录并锁定再次连接。`,
        });
      }
      throw error;
    }
  }

  async disconnect() {
    if (this.stopPromise) return this.stopPromise;
    if (this.startPromise) await this.startPromise.catch(() => {});
    if (!this.session) return this.getStatus();
    const session = this.session;
    this.stopPromise = (async () => {
      this._updateSessionStatus(session, { status: 'stopping', connected: false });
      this._stopHeartbeat(session);
      await this._stopTrafficMonitor(session).catch(() => {});
      await writeFileAtomic(session.stopPath, `${session.sessionId}\n`);
      const deadline = Date.now() + 45000;
      while (Date.now() < deadline) {
        await delay(500);
        const status = await this._readAgentStatus(session);
        if (status?.status === 'stopped' || status?.status === 'stopped_with_warning') {
          const result = { ...status, connected: false, nodeId: session.node.id, nodeName: session.node.name, mode: session.mode, interfaceName: session.interfaceName || 'SSTap Next', logPath: session.logPath };
          this.session = null;
          await fs.rm(session.configPath, { force: true }).catch(() => {});
          await fs.rm(session.sessionPath, { force: true }).catch(() => {});
          await fs.rm(session.heartbeatPath, { force: true }).catch(() => {});
          await fs.rm(session.stopPath, { force: true }).catch(() => {});
          // Keep the log/status files for diagnostics; they contain no node credentials.
          this._publish(result);
          return result;
        }
        if (status?.status === 'cleanup_error') {
          this._updateSessionStatus(session, { ...status, connected: false });
          throw new Error(`${status.lastError || 'TUN 清理失败'}；请不要再次启动系统代理。`);
        }
        if (status?.status === 'error') {
          this.session = null;
          this._publish({ ...status, connected: false, nodeId: session.node.id, nodeName: session.node.name, mode: session.mode, logPath: session.logPath });
          throw new Error(status.lastError || 'Agent 报告 TUN 退出异常，请检查日志。');
        }
      }
      const timeoutMessage = `等待 TUN 清理超时（45 秒）。不要继续连接；请检查接口“${session.interfaceName || 'SSTap Next'}”是否仍存在。日志：${session.logPath}`;
      this._updateSessionStatus(session, { status: 'cleanup_error', connected: false, lastError: timeoutMessage });
      throw new Error(timeoutMessage);
    })().finally(() => { this.stopPromise = null; });
    return this.stopPromise;
  }

  async dispose() {
    if (this.session) return this.disconnect();
    return this.getStatus();
  }
}

module.exports = { TunController, captureProcess };
