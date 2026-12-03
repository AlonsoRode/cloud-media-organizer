import { execFileSync } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const THIS_DIR = path.dirname(fsSync.realpathSync(fileURLToPath(import.meta.url)));
const PYTHON_EMBEDDER_SCRIPT = path.join(THIS_DIR, 'embed-ass-fonts.py');

export const FONT_FILE_EXTENSIONS = new Set(['ttf', 'otf', 'ttc']);
const FONT_ARCHIVE_EXT_RE = /\.(zip|rar|7z)$/i;
const FONT_KEYWORD_RE = /(?:^|[\s._\-\[(【（/])(?:fonts?|字体)(?:$|[\s._\-\])】）/])/i;
const FONT_EMBEDDED_SUFFIX_RE = /\.font\.ass$/i;
const TC_LANG_RE = /(?:[._\-\s\[（(【])(?:tc|cht|tcjp|jptc|tc_jp|jp_tc|big5|繁体(?:中文)?|繁中|繁日(?:双语)?)(?:[)\]）】]?)(?=\.ass$)/i;
const SC_LANG_RE = /(?:[._\-\s\[（(【])(?:sc|chs|scjp|jpsc|sc_jp|jp_sc|gb|简体(?:中文)?|简中|简日(?:双语)?)(?:[)\]）】]?)(?=\.ass$)/i;

function getExt(name = '') {
  const idx = String(name).lastIndexOf('.');
  return idx > 0 ? String(name).slice(idx + 1).toLowerCase() : '';
}

/**
 * 净化来自网盘 API 的文件名/目录段，防止路径穿越（如 ../ 或绝对路径）逃逸出临时工作目录
 */
export function sanitizeLocalPathSegment(raw = '', fallback = 'item') {
  const normalized = String(raw || '')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/[\\/]+/g, '_')
    .replace(/[:*?"<>|]/g, '_')
    .trim();
  if (!normalized || normalized === '.' || normalized === '..' || /^\.+$/.test(normalized)) {
    return fallback;
  }
  return normalized.replace(/\.\.+/g, '_');
}

function resolveContainedPath(baseDir, ...segments) {
  const resolvedBase = path.resolve(baseDir);
  const safeSegments = segments.map((s, idx) => sanitizeLocalPathSegment(s, `seg_${idx}`));
  const resolvedTarget = path.resolve(resolvedBase, ...safeSegments);
  const rel = path.relative(resolvedBase, resolvedTarget);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`拦截非法临时文件路径逃逸: ${segments.join('/')}`);
  }
  return resolvedTarget;
}

let _cachedPythonCmd = null;
function findPythonExecutable() {
  if (_cachedPythonCmd) return _cachedPythonCmd;
  const candidates =
    process.platform === 'win32'
      ? [
          { bin: 'python', prefixArgs: [] },
          { bin: 'python3', prefixArgs: [] },
          { bin: 'py', prefixArgs: ['-3'] },
        ]
      : [
          { bin: 'python3', prefixArgs: [] },
          { bin: 'python', prefixArgs: [] },
        ];
  for (const cand of candidates) {
    try {
      execFileSync(cand.bin, [...cand.prefixArgs, '--version'], { stdio: 'ignore' });
      _cachedPythonCmd = cand;
      return cand;
    } catch {
      // try next candidate
    }
  }
  throw new Error('未检测到可用的 Python 3 运行环境，请先安装 Python 3 并执行 pip install fonttools');
}

export function buildEmbeddedAssName(originalName = '') {
  if (FONT_EMBEDDED_SUFFIX_RE.test(originalName)) return originalName;
  return originalName.replace(/\.ass$/i, '.font.ass');
}

/**
 * 扫描目录树文件列表，识别是否同时包含字体资源（字体文件或字体压缩包）与外挂 .ass 字幕
 */
export function detectFontAndAssResources(files = [], { fontLang = 'all' } = {}) {
  const fontFiles = [];
  const fontArchives = [];
  const allAssFiles = [];
  const embeddedKeys = new Set();

  for (const f of files) {
    const name = String(f.name || '');
    const relFolder = String(f.relativeDir || f.relativeFolder || f.relPath || '');
    const ext = getExt(name);

    if (FONT_FILE_EXTENSIONS.has(ext)) {
      fontFiles.push(f);
    } else if (
      FONT_ARCHIVE_EXT_RE.test(name) &&
      (FONT_KEYWORD_RE.test(name.replace(FONT_ARCHIVE_EXT_RE, '')) || FONT_KEYWORD_RE.test(relFolder))
    ) {
      fontArchives.push(f);
    } else if (ext === 'ass') {
      if (FONT_EMBEDDED_SUFFIX_RE.test(name)) {
        embeddedKeys.add(`${f.parentId}:${name.toLowerCase()}`);
      } else {
        allAssFiles.push(f);
      }
    }
  }

  const filteredAss = allAssFiles.filter((f) => {
    const norm = String(fontLang || 'all').toLowerCase();
    if (norm === 'sc' || norm === 'chs') {
      return !TC_LANG_RE.test(f.name);
    }
    if (norm === 'tc' || norm === 'cht') {
      return TC_LANG_RE.test(f.name) && !SC_LANG_RE.test(f.name);
    }
    return true;
  });

  const pendingAssFiles = [];
  const alreadyEmbeddedAssFiles = [];
  for (const f of filteredAss) {
    const targetName = buildEmbeddedAssName(f.name);
    if (embeddedKeys.has(`${f.parentId}:${targetName.toLowerCase()}`)) {
      alreadyEmbeddedAssFiles.push(f);
    } else {
      pendingAssFiles.push(f);
    }
  }

  const hasFonts = fontFiles.length > 0 || fontArchives.length > 0;
  const hasAss = allAssFiles.length > 0;

  return {
    hasFonts,
    hasAss,
    eligible: hasFonts && hasAss,
    fontFiles,
    fontArchives,
    allAssFiles,
    filteredAssFiles: filteredAss,
    pendingAssFiles,
    alreadyEmbeddedAssFiles,
  };
}

export function formatFontEmbedPrompt(detection, { driveType = '115', cid = '' } = {}) {
  if (!detection?.eligible) return '';
  const fontDesc = [];
  if (detection.fontArchives.length > 0) {
    fontDesc.push(
      `${detection.fontArchives.length} 个字体压缩包（${detection.fontArchives
        .map((a) => `${a.name} ${(Number(a.size || 0) / 1024 / 1024).toFixed(1)}MB`)
        .join('、')}）`
    );
  }
  if (detection.fontFiles.length > 0) {
    fontDesc.push(`${detection.fontFiles.length} 个散落字体文件`);
  }
  const lines = [
    '',
    '============================================================',
    '【检测到字体资源 + 外挂 ASS 字幕（电视/NAS 完美渲染建议）】',
    `  字体来源: ${fontDesc.join(' + ')}`,
    `  外挂 ASS 字幕: 共 ${detection.allAssFiles.length} 个（已内嵌字体 ${detection.alreadyEmbeddedAssFiles.length} 个，待处理 ${detection.pendingAssFiles.length} 个）`,
  ];
  if (detection.pendingAssFiles.length > 0) {
    lines.push(
      '  说明: 电视/NAS 影视中心（绿联/极空间/飞牛等）无法安装系统字体，建议将字体精准子集化后直接内嵌进 .ass 文件（生成 .font.ass，不改动视频、保留原字幕）。'
    );
    if (driveType === '115' && cid) {
      lines.push(
        `  一键执行命令: node "<skill>/scripts/organizer.mjs" --drive 115 --embed-fonts --execute --cid "${cid}"`
      );
    }
  } else {
    lines.push('  状态: 所有外挂 .ass 字幕均已存在对应的 .font.ass 内嵌字体版本，无需重复处理。');
  }
  lines.push('============================================================');
  return lines.join('\n');
}

function findArchiveExtractor() {
  const candidates =
    process.platform === 'win32'
      ? [
          { type: 'bz', bin: 'C:\\Program Files\\Bandizip\\bz.exe' },
          { type: '7z', bin: 'C:\\Program Files\\7-Zip\\7z.exe' },
          { type: '7z', bin: 'C:\\Program Files (x86)\\7-Zip\\7z.exe' },
          { type: 'unrar', bin: 'C:\\Program Files\\WinRAR\\UnRAR.exe' },
          { type: 'winrar', bin: 'C:\\Program Files\\WinRAR\\WinRAR.exe' },
        ]
      : [
          { type: '7z', bin: '/usr/bin/7z' },
          { type: '7z', bin: '/usr/local/bin/7z' },
          { type: '7z', bin: '/opt/homebrew/bin/7z' },
          { type: 'unrar', bin: '/usr/bin/unrar' },
        ];

  for (const c of candidates) {
    if (fsSync.existsSync(c.bin)) return c;
  }
  return { type: 'tar', bin: 'tar' };
}

function extractArchiveLocally(archivePath, destDir) {
  fsSync.mkdirSync(destDir, { recursive: true });
  const ext = getExt(archivePath);

  if (ext === 'zip') {
    try {
      const py = findPythonExecutable();
      execFileSync(
        py.bin,
        [
          ...py.prefixArgs,
          '-c',
          'import sys, zipfile\nwith zipfile.ZipFile(sys.argv[1]) as zf:\n    zf.extractall(sys.argv[2])',
          archivePath,
          destDir,
        ],
        { stdio: 'pipe' }
      );
      return;
    } catch {
      // fall through to external extractor
    }
  }

  const tool = findArchiveExtractor();
  if (tool.type === 'bz') {
    execFileSync(tool.bin, ['x', '-y', `-o:${destDir}`, archivePath], { stdio: 'pipe' });
  } else if (tool.type === '7z') {
    execFileSync(tool.bin, ['x', archivePath, `-o${destDir}`, '-y'], { stdio: 'pipe' });
  } else if (tool.type === 'unrar') {
    execFileSync(tool.bin, ['x', '-y', archivePath, destDir + path.sep], { stdio: 'pipe' });
  } else if (tool.type === 'winrar') {
    execFileSync(tool.bin, ['x', '-ibck', '-y', archivePath, destDir + path.sep], { stdio: 'pipe' });
  } else {
    execFileSync(tool.bin, ['-xf', archivePath, '-C', destDir], { stdio: 'pipe' });
  }
}

/**
 * 仅在已登录 115 浏览器沙盒内通过原生下载拉取单个文件，绝不暴露 Cookie/Token/签名直链
 */
async function download115FileViaBrowser(session, pickCode, targetDir, expectedFileName, timeoutSec = 90) {
  fsSync.mkdirSync(targetDir, { recursive: true });
  const beforeFiles = new Set(fsSync.readdirSync(targetDir));

  await session
    .send('Browser.setDownloadBehavior', {
      behavior: 'allow',
      downloadPath: targetDir,
      eventsEnabled: true,
    })
    .catch(async () => {
      await session.send('Page.setDownloadBehavior', {
        behavior: 'allow',
        downloadPath: targetDir,
      });
    });

  const trigger = await session.evaluate(`(async () => {
    const pc = ${JSON.stringify(String(pickCode))};
    const r = await fetch('https://webapi.115.com/files/download?pickcode=' + encodeURIComponent(pc), {
      credentials: 'include'
    });
    const j = await r.json();
    if (!j || !j.state || !j.file_url) {
      return { ok: false, errno: j?.errno || j?.errNo || 0, msg: j?.msg || j?.error || 'download api failed' };
    }
    const a = document.createElement('a');
    a.href = j.file_url;
    a.download = ${JSON.stringify(String(expectedFileName))};
    document.body.appendChild(a);
    a.click();
    a.remove();
    return { ok: true, serverName: j.file_name || '' };
  })()`);

  if (!trigger?.ok) {
    throw new Error(`115 下载触发失败 (${expectedFileName}): errno=${trigger?.errno} ${trigger?.msg}`);
  }

  const deadline = Date.now() + timeoutSec * 1000;
  while (Date.now() < deadline) {
    await sleep(400);
    const nowFiles = fsSync.readdirSync(targetDir);
    const inProgress = nowFiles.some((f) => f.endsWith('.crdownload') || f.endsWith('.tmp'));
    const added = nowFiles.filter((f) => !beforeFiles.has(f) && !f.endsWith('.crdownload') && !f.endsWith('.tmp'));
    if (added.length > 0 && !inProgress) {
      const downloadedPath = path.join(targetDir, added[0]);
      if (fsSync.statSync(downloadedPath).size > 0) {
        return downloadedPath;
      }
    }
    const exactPath = resolveContainedPath(targetDir, expectedFileName);
    if (fsSync.existsSync(exactPath) && !inProgress && fsSync.statSync(exactPath).size > 0) {
      return exactPath;
    }
  }
  throw new Error(`等待 115 浏览器下载完成超时 (${expectedFileName})`);
}

/**
 * 批量下载 115 小型 .ass 文本字幕（优先浏览器内直读避免触发大量磁盘下载事件，遇跨域时自动回退原生下载）
 */
async function download115AssFile(session, file, destPath, fallbackDownloadDir) {
  fsSync.mkdirSync(path.dirname(destPath), { recursive: true });
  const directRes = await session.evaluate(`(async () => {
    const pc = ${JSON.stringify(String(file.pickCode))};
    const r = await fetch('https://webapi.115.com/files/download?pickcode=' + encodeURIComponent(pc), {
      credentials: 'include'
    });
    const j = await r.json();
    if (!j || !j.state || !j.file_url) {
      return { ok: false, stage: 'api', errno: j?.errno || j?.errNo || 0, msg: j?.msg || j?.error || '' };
    }
    try {
      const fr = await fetch(j.file_url);
      if (!fr.ok) return { ok: false, stage: 'fetch', status: fr.status };
      const buf = new Uint8Array(await fr.arrayBuffer());
      let bin = '';
      const chunk = 0x8000;
      for (let i = 0; i < buf.length; i += chunk) {
        bin += String.fromCharCode.apply(null, buf.subarray(i, i + chunk));
      }
      return { ok: true, b64: btoa(bin) };
    } catch (e) {
      return { ok: false, stage: 'cors', msg: String(e?.message || e) };
    }
  })()`);

  if (directRes?.ok && directRes.b64) {
    await fs.writeFile(destPath, Buffer.from(directRes.b64, 'base64'));
    return destPath;
  }

  // Fallback to native browser download into isolated temp dir
  const dlDir = resolveContainedPath(fallbackDownloadDir, `sub_${file.id}`);
  const downloaded = await download115FileViaBrowser(session, file.pickCode, dlDir, file.name, 45);
  await fs.copyFile(downloaded, destPath);
  return destPath;
}

/**
 * 将本地已生成的 .font.ass 文件批量上传回指定 115 目录 (cid) 并逐个校验落地大小
 */
async function upload115FilesToFolder(bridge, session, targetCid, uploadItems, { batchSize = 10, onProgress } = {}) {
  if (uploadItems.length === 0) return { uploadedCount: 0, verifiedCount: 0 };

  await session.send('Page.enable');
  await session.send('DOM.enable');
  await session.send('Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => {});

  // 导航至目标文件夹，让 115 官方上传器自动绑定该 cid
  const targetUrl = `https://115.com/?cid=${encodeURIComponent(String(targetCid))}&offset=0&tab=&mode=wangpan`;
  await session.send('Page.navigate', { url: targetUrl });
  await sleep(3500);

  // 确保 wangpan iframe 已加载至 targetCid
  for (let i = 0; i < 15; i++) {
    const active = await bridge.detectActiveCid().catch(() => ({ cid: null }));
    if (String(active.cid) === String(targetCid)) break;
    await sleep(500);
  }

  let verifiedTotal = 0;

  try {
    for (let start = 0; start < uploadItems.length; start += batchSize) {
      const batch = uploadItems.slice(start, start + batchSize);
      const localPaths = batch.map((x) => x.localPath);

      let q = { nodeId: 0 };
      for (let attempt = 0; attempt < 4 && !q.nodeId; attempt++) {
        let { root } = await session.send('DOM.getDocument', { depth: 2 });
        q = await session.send('DOM.querySelector', {
          nodeId: root.nodeId,
          selector: 'input[type="file"]',
        });
        if (q.nodeId) break;

        await session.send('Page.setInterceptFileChooserDialog', { enabled: true });
        await session.send('Runtime.evaluate', {
          expression: `(() => {
            const f = document.querySelector('iframe[name="wangpan"]');
            const btn = f?.contentDocument?.querySelector('a[menu="upload"]') || f?.contentDocument?.querySelector('a[menu="_upload"]');
            if (btn) btn.click();
          })()`,
          userGesture: true,
        });
        await sleep(1500);
        await session.send('Page.setInterceptFileChooserDialog', { enabled: false });
        ({ root } = await session.send('DOM.getDocument', { depth: 2 }));
        q = await session.send('DOM.querySelector', {
          nodeId: root.nodeId,
          selector: 'input[type="file"]',
        });
      }

      if (!q.nodeId) {
        throw new Error(`未在 115 目标目录 (cid=${targetCid}) 找到原生上传控件 input[type="file"]`);
      }

      await session.send('DOM.setFileInputFiles', {
        nodeId: q.nodeId,
        files: localPaths,
      });

      // 轮询 115 目录确认本批次所有文件全部落地且大小一致
      const expectedMap = new Map(batch.map((b) => [b.uploadName, b.expectedSize]));
      const deadline = Date.now() + Math.max(60000, batch.length * 12000);
      let batchVerified = 0;
      while (Date.now() < deadline) {
        await sleep(1500);
        const list = await bridge.listDirectChildren(targetCid);
        const byName = new Map(list.files.map((f) => [f.name, f]));
        batchVerified = 0;
        for (const [uname, esize] of expectedMap) {
          const hit = byName.get(uname);
          if (hit && Number(hit.size) === Number(esize)) {
            batchVerified += 1;
          }
        }
        if (batchVerified === expectedMap.size) break;
      }

      verifiedTotal += batchVerified;
      onProgress?.(
        `  [上传进度] cid=${targetCid} 本批 ${batch.length} 个，已校验落地 ${batchVerified}/${batch.length}（累计 ${verifiedTotal}/${uploadItems.length}）`
      );
      if (batchVerified < batch.length) {
        throw new Error(`目录 cid=${targetCid} 本批上传校验不完整（期望 ${batch.length}，实到 ${batchVerified}）`);
      }
      await sleep(800);
    }
  } finally {
    await session.send('Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => {});
  }

  return { uploadedCount: uploadItems.length, verifiedCount: verifiedTotal };
}

/**
 * 突破 115 网页端单文件 200MB 下载限制：
 * 对超过 195MB 的超大字体压缩包，先通过 115 云端解压至同目录临时文件夹，
 * 再逐个拉取内部独立的 .ttf/.otf/.ttc 字体文件，最后将云端临时文件夹移入回收站。
 */
async function downloadOversized115FontArchiveViaCloudExtract(bridge, session, arch, extractDest, onLog) {
  const pickCode = String(arch.pickCode || '');
  fsSync.mkdirSync(extractDest, { recursive: true });
  onLog(`  [超大字体包突破] "${arch.name}" (${(arch.size / 1024 / 1024).toFixed(1)} MB) 超出 115 网页 200MB 限制，自动切换为 115 云端解压分文件拉取...`);

  // 1. 索引压缩包顶层目录项（大体积 7z/rar 云端解析期间 extract_info 可能先返回 state=true 但 items=[]，必须等到 items.length > 0）
  let rootRes = await bridge._fetchArchiveDirEntries(pickCode, '文件');
  if (!rootRes.state || !Array.isArray(rootRes.items) || rootRes.items.length === 0) {
    const pushRes = await session.evaluate(`(async () => {
      const body = new URLSearchParams();
      body.set('pick_code', ${JSON.stringify(pickCode)});
      const resp = await fetch('https://webapi.115.com/files/push_extract', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
        body: body.toString(),
      });
      return await resp.json();
    })()`);
    if (!pushRes?.state) {
      throw new Error(`115 云解压预解析失败 (${arch.name}): ${pushRes?.error || pushRes?.msg || '未知错误'}`);
    }
    for (let i = 0; i < 90; i++) {
      await sleep(1000);
      rootRes = await bridge._fetchArchiveDirEntries(pickCode, '文件');
      if (rootRes.state && Array.isArray(rootRes.items) && rootRes.items.length > 0) break;
    }
  }
  if (!rootRes.state || !Array.isArray(rootRes.items) || rootRes.items.length === 0) {
    throw new Error(`未能获取超大字体包 (${arch.name}) 的云端目录结构`);
  }

  const topFiles = rootRes.items.filter((x) => !x.isDir).map((x) => x.name);
  const topDirs = rootRes.items.filter((x) => x.isDir).map((x) => x.name);

  // 2. 在压缩包同目录建立临时云解压目录并提交解压任务
  const stagingName = `_字体临时解压_${Date.now().toString(36)}_`;
  const staging = await bridge.ensureFolder(arch.parentId, stagingName);
  try {
    const addRes = await session.evaluate(`(async () => {
      const body = new URLSearchParams();
      body.set('pick_code', ${JSON.stringify(pickCode)});
      body.set('to_pid', ${JSON.stringify(String(staging.cid))});
      body.set('paths', '文件');
      for (const f of ${JSON.stringify(topFiles)}) body.append('extract_file[]', f);
      for (const d of ${JSON.stringify(topDirs)}) body.append('extract_dir[]', d);
      const resp = await fetch('https://webapi.115.com/files/add_extract_file', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
        body: body.toString(),
      });
      return await resp.json();
    })()`);
    if (!addRes?.state) {
      throw new Error(`115 云端解压字体包失败 (${arch.name}): ${addRes?.error || addRes?.msg || '未知错误'}`);
    }

    const extractId = addRes?.data?.extract_id ?? addRes?.extract_id ?? null;
    let percent = Number(addRes?.data?.percent ?? addRes?.percent ?? (extractId ? 0 : 100));
    if (extractId && percent < 100) {
      for (let i = 0; i < 90; i++) {
        await sleep(1000);
        const progRes = await session.evaluate(`(async () => {
          const resp = await fetch(
            'https://webapi.115.com/files/add_extract_file?extract_id=' + encodeURIComponent(${JSON.stringify(String(extractId))}) + '&_=' + Date.now(),
            { credentials: 'include' }
          );
          return await resp.json();
        })()`);
        percent = Number(progRes?.data?.percent ?? progRes?.percent ?? percent);
        if (percent >= 100) break;
        if (progRes?.state === false) {
          throw new Error(`115 云端解压中断 (${arch.name}): ${progRes?.error || progRes?.msg || ''}`);
        }
      }
    }
    await sleep(800);

    // 3. 扫描临时解压目录中的所有单字体文件并逐个拉取
    const extractedTree = await bridge.scanTargetResourceTree(staging.cid, {
      maxSubfolderDepth: 6,
      includeSeasonFolders: true,
    });
    const innerFonts = extractedTree.files.filter((f) => FONT_FILE_EXTENSIONS.has(getExt(f.name)));
    onLog(`  云端解压完成，提取到 ${innerFonts.length} 个独立字体文件，开始分批拉取...`);

    for (let i = 0; i < innerFonts.length; i++) {
      const ff = innerFonts[i];
      const slotDir = path.join(extractDest, `cf_${i}`);
      await download115FileViaBrowser(session, ff.pickCode, slotDir, ff.name, 120);
      if ((i + 1) % 10 === 0 || i + 1 === innerFonts.length) {
        onLog(`  已拉取云解压字体 ${i + 1}/${innerFonts.length}`);
      }
      await sleep(150);
    }
  } finally {
    // 清理云端临时解压目录至回收站，保持用户原目录零污染
    await bridge.deleteItemsToRecycleBin(arch.parentId, [staging.cid]).catch(() => {});
  }
}

/**
 * 端到端执行 115 网盘 ASS 字幕字体子集化内嵌工作流
 */
export async function run115FontEmbeddingWorkflow({
  bridge,
  session,
  treeInfo,
  runtimeRootDir,
  fontLang = 'all',
  dryRun = true,
  keepTemp = false,
  onLog = console.log,
}) {
  if (bridge.driveType !== '115') {
    throw new Error(`--embed-fonts 当前仅支持 115 网盘（当前网盘: ${bridge.driveLabel}）`);
  }

  const detection = detectFontAndAssResources(treeInfo.files, { fontLang });
  if (!detection.hasFonts) {
    onLog('未在目标目录树中检测到字体文件 (.ttf/.otf/.ttc) 或字体压缩包 (Fonts.rar/7z/zip)，无需执行字体内嵌。');
    return { detection, processed: 0, uploaded: 0 };
  }
  if (detection.allAssFiles.length === 0) {
    onLog('目标目录树中未找到外挂 .ass 字幕文件，无需执行字体内嵌。');
    return { detection, processed: 0, uploaded: 0 };
  }

  onLog('\n================ ASS 字体子集化内嵌预览 ================');
  onLog(`目标目录: ${treeInfo.fullPathText} (cid=${treeInfo.rootCid})`);
  onLog(`语言过滤: ${fontLang}`);
  onLog(
    `字体资源: 压缩包 ${detection.fontArchives.length} 个 [${detection.fontArchives.map((x) => x.name).join(', ')}]，散落字体 ${detection.fontFiles.length} 个`
  );
  onLog(
    `ASS 字幕: 总计 ${detection.allAssFiles.length} 个，筛选后 ${detection.filteredAssFiles.length} 个，已存在 .font.ass 跳过 ${detection.alreadyEmbeddedAssFiles.length} 个，待处理 ${detection.pendingAssFiles.length} 个`
  );

  if (detection.pendingAssFiles.length === 0) {
    onLog('所有符合条件的 .ass 字幕均已有对应的 .font.ass 内嵌字体版本，无需重复处理。');
    return { detection, processed: 0, uploaded: 0 };
  }

  const previewSample = detection.pendingAssFiles.slice(0, 8);
  onLog('待处理字幕示例:');
  for (const s of previewSample) {
    const dirPrefix = s.relativeDir || s.relativeFolder || '';
    onLog(`  - ${dirPrefix ? dirPrefix + '/' : ''}${s.name}  ==>  ${buildEmbeddedAssName(s.name)}`);
  }
  if (detection.pendingAssFiles.length > previewSample.length) {
    onLog(`  ... 其余 ${detection.pendingAssFiles.length - previewSample.length} 个字幕`);
  }

  if (dryRun) {
    onLog('\n当前为 Dry-Run 预览模式，未执行下载、子集化与上传。确认后请添加 --execute 执行。');
    return { detection, processed: 0, uploaded: 0 };
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const workDir = path.join(runtimeRootDir || os.tmpdir(), `font-embed-${treeInfo.rootCid}-${stamp}`);
  const archivesDir = path.join(workDir, 'archives');
  const fontsDir = path.join(workDir, 'fonts');
  const subsInDir = path.join(workDir, 'subs-in');
  const subsOutDir = path.join(workDir, 'subs-out');
  const subDlFallbackDir = path.join(workDir, 'sub-dl-fallback');

  fsSync.mkdirSync(archivesDir, { recursive: true });
  fsSync.mkdirSync(fontsDir, { recursive: true });
  fsSync.mkdirSync(subsInDir, { recursive: true });
  fsSync.mkdirSync(subsOutDir, { recursive: true });

  try {
    // Step 1: 下载字体压缩包 & 散落字体
    onLog('\n--- Step 1: 从 115 拉取字体资源并解压 ---');
    const WEB_DL_SAFE_LIMIT = 199 * 1024 * 1024;
    for (let i = 0; i < detection.fontArchives.length; i++) {
      const arch = detection.fontArchives[i];
      const extractDest = path.join(fontsDir, `pack_${i}`);
      if (Number(arch.size || 0) >= WEB_DL_SAFE_LIMIT) {
        await downloadOversized115FontArchiveViaCloudExtract(bridge, session, arch, extractDest, onLog);
        await sleep(300);
        continue;
      }
      const dlSlot = path.join(archivesDir, `pack_${i}`);
      onLog(`  正在下载字体包 (${i + 1}/${detection.fontArchives.length}): ${arch.name} (${(arch.size / 1024 / 1024).toFixed(2)} MB)...`);
      try {
        const localArch = await download115FileViaBrowser(session, arch.pickCode, dlSlot, arch.name, 300);
        onLog(`  正在解压: ${path.basename(localArch)} ...`);
        extractArchiveLocally(localArch, extractDest);
      } catch (dlErr) {
        if (/超出限制|电脑端/.test(String(dlErr?.message || ''))) {
          await downloadOversized115FontArchiveViaCloudExtract(bridge, session, arch, extractDest, onLog);
          await sleep(300);
          continue;
        }
        throw dlErr;
      }
      // 检查解压后是否存在嵌套字体压缩包并自动展开一层
      const walkNested = (dir) => {
        for (const ent of fsSync.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, ent.name);
          if (ent.isDirectory()) walkNested(full);
          else if (FONT_ARCHIVE_EXT_RE.test(ent.name)) {
            extractArchiveLocally(full, path.join(dir, `_nested_${path.parse(ent.name).name}`));
          }
        }
      };
      walkNested(extractDest);
      await sleep(300);
    }

    for (let i = 0; i < detection.fontFiles.length; i++) {
      const ff = detection.fontFiles[i];
      const dlSlot = path.join(fontsDir, `loose_${i}`);
      onLog(`  正在下载散落字体 (${i + 1}/${detection.fontFiles.length}): ${ff.name}...`);
      await download115FileViaBrowser(session, ff.pickCode, dlSlot, ff.name, 90);
      await sleep(200);
    }

    // Step 2: 批量拉取待处理的 .ass 字幕
    onLog(`\n--- Step 2: 拉取待处理 ASS 字幕（共 ${detection.pendingAssFiles.length} 个） ---`);
    const manifestTasks = [];
    for (let i = 0; i < detection.pendingAssFiles.length; i++) {
      const sub = detection.pendingAssFiles[i];
      const safeParentDir = sanitizeLocalPathSegment(String(sub.parentId), `dir_${i}`);
      const safeSubName = sanitizeLocalPathSegment(sub.name, `sub_${i}.ass`);
      const outName = buildEmbeddedAssName(safeSubName);
      const inPath = resolveContainedPath(subsInDir, safeParentDir, safeSubName);
      const outPath = resolveContainedPath(subsOutDir, safeParentDir, outName);
      await download115AssFile(session, sub, inPath, subDlFallbackDir);
      manifestTasks.push({
        input: inPath,
        output: outPath,
        parentId: String(sub.parentId),
        uploadName: outName,
        origName: sub.name,
      });
      if ((i + 1) % 10 === 0 || i + 1 === detection.pendingAssFiles.length) {
        onLog(`  已拉取字幕 ${i + 1}/${detection.pendingAssFiles.length}`);
      }
      await sleep(120);
    }

    // Step 3: 调用 Python 引擎执行批量子集化与 [Fonts] 内嵌
    onLog('\n--- Step 3: 执行字体精准子集化与 ASS [Fonts] 区块内嵌 ---');
    const manifestPath = path.join(workDir, 'manifest.json');
    await fs.writeFile(
      manifestPath,
      JSON.stringify(manifestTasks.map((t) => ({ input: t.input, output: t.output }))),
      'utf8'
    );

    const py = findPythonExecutable();
    const pyStdout = execFileSync(
      py.bin,
      [...py.prefixArgs, PYTHON_EMBEDDER_SCRIPT, '--fonts-dir', fontsDir, '--manifest', manifestPath],
      {
        encoding: 'utf8',
        env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
        maxBuffer: 50 * 1024 * 1024,
      }
    );
    const report = JSON.parse(pyStdout);
    onLog(
      `  字体库已索引 ${report.indexedPackFonts} 个字形面 | 子集化结果: 成功 ${report.succeeded} 个, 跳过 ${report.skipped} 个, 失败 ${report.failed} 个`
    );

    const missingSet = new Set();
    for (const r of report.results || []) {
      for (const mf of r.missingFonts || []) missingSet.add(mf);
      if (r.error) onLog(`  [!] 处理失败 ${path.basename(r.input)}: ${r.error}`);
    }
    if (missingSet.size > 0) {
      onLog(`  [提示] 以下字体未在字体包及系统字体中找到（已保留原名）: ${[...missingSet].join(', ')}`);
    }

    // Step 4: 按目标目录分组批量上传回 115 并核验大小
    const groupedUploads = new Map();
    for (let i = 0; i < manifestTasks.length; i++) {
      const task = manifestTasks[i];
      const res = report.results[i];
      if (!res || res.skipped || res.error || !fsSync.existsSync(task.output)) {
        onLog(
          `  [跳过上传] ${task.uploadName}: exists=${fsSync.existsSync(task.output)}, skipped=${Boolean(res?.skipped)}, reason=${res?.reason || ''}, error=${res?.error || ''}`
        );
        continue;
      }
      if (!groupedUploads.has(task.parentId)) groupedUploads.set(task.parentId, []);
      groupedUploads.get(task.parentId).push({
        localPath: task.output,
        uploadName: task.uploadName,
        expectedSize: fsSync.statSync(task.output).size,
      });
    }

    onLog(`\n--- Step 4: 分目录上传 .font.ass 回 115 并校验（共 ${groupedUploads.size} 个目录） ---`);
    let totalUploaded = 0;
    for (const [parentCid, items] of groupedUploads) {
      const upRes = await upload115FilesToFolder(bridge, session, parentCid, items, {
        batchSize: 6,
        onProgress: onLog,
      });
      totalUploaded += upRes.verifiedCount;
    }

    await bridge.reloadView(treeInfo.rootCid).catch(() => {});
    onLog('\n============================================================');
    onLog(
      `ASS 字体子集化内嵌全部完成！共成功处理 ${report.succeeded} 个字幕，校验回传 115 共 ${totalUploaded} 个 .font.ass 文件（原字幕均完好保留）。`
    );
    onLog('============================================================\n');

    return { detection, report, processed: report.succeeded, uploaded: totalUploaded };
  } finally {
    if (!keepTemp) {
      await fs.rm(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }).catch(() => {});
    }
  }
}
