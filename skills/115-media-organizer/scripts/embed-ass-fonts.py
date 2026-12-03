#!/usr/bin/env python3
"""
ASS 字幕字体精准子集化与 [Fonts] 区块无损内嵌工具 (115-media-organizer 配套引擎)

核心能力：
1. 递归扫描字体目录（支持 .ttf / .otf / .ttc），自动解析 Family / Full / PostScript / Typographic 名称，
   完全免疫压缩包解压产生的乱码文件名，并支持缺失字体自动回退查询系统字体目录；
2. 精准解析 .ass 的 [V4+ Styles] 与 [Events]（支持 *Default 前缀、行内 \\fn 切换、\\r 样式重置、@ 竖排前缀），
   仅提取每集实际用到的字形进行子集化裁剪（常见 40MB+ 字体包单集裁剪至 200~500KB）；
3. 为子集字体分配确定性纯 ASCII 字族名，彻底消除 Android TV / NAS 播放器（绿联、极空间、飞牛、Kodi、Infuse）
   因中文/日文字体名编码差异导致的匹配失败；
4. 严格按 ASS v4+ 规范执行 UUEncode 编码写入 [Fonts] 区块，并执行逐字节反向解码校验。
"""

import argparse
from concurrent.futures import ProcessPoolExecutor
import glob
import hashlib
import io
import json
import logging
import os
import re
import sys
from pathlib import Path

from fontTools.misc import sstruct
from fontTools.subset import Options, Subsetter
from fontTools.ttLib import TTCollection, TTFont
from fontTools.ttLib.tables._h_e_a_d import headFormat as _HEAD_FORMAT
from fontTools.ttLib.tables._h_e_a_d import table__h_e_a_d as _TableHead

logging.getLogger('fontTools').setLevel(logging.ERROR)

# 兼容老式字幕组国产/日文字体中 head 表末尾携带多余非零填充字节的常见畸形，避免 fontTools 抛出无消息 AssertionError
_HEAD_STD_SIZE = sstruct.calcsize(_HEAD_FORMAT)
_ORIG_HEAD_DECOMPILE = _TableHead.decompile


def _tolerant_head_decompile(self, data, ttFont):
    if len(data) > _HEAD_STD_SIZE:
        data = data[:_HEAD_STD_SIZE]
    return _ORIG_HEAD_DECOMPILE(self, data, ttFont)


_TableHead.decompile = _tolerant_head_decompile

BASIC_FALLBACK_CHARS = ' 0123456789.,!?-—…()（）[]【】「」『』~·:：;；"\'%/\\+='


def ass_uuencode(data: bytes) -> str:
    """ASS v4+ standard UUEncode (offset 33, 80 chars per line)."""
    out = []
    n = len(data)
    i = 0
    while i < n:
        rem = n - i
        if rem >= 3:
            b0, b1, b2 = data[i], data[i + 1], data[i + 2]
            out.append(
                chr((b0 >> 2) + 33)
                + chr((((b0 & 0x03) << 4) | (b1 >> 4)) + 33)
                + chr((((b1 & 0x0F) << 2) | (b2 >> 6)) + 33)
                + chr((b2 & 0x3F) + 33)
            )
            i += 3
        elif rem == 2:
            b0, b1 = data[i], data[i + 1]
            out.append(
                chr((b0 >> 2) + 33)
                + chr((((b0 & 0x03) << 4) | (b1 >> 4)) + 33)
                + chr(((b1 & 0x0F) << 2) + 33)
            )
            i += 2
        else:
            b0 = data[i]
            out.append(chr((b0 >> 2) + 33) + chr(((b0 & 0x03) << 4) + 33))
            i += 1
    full = ''.join(out)
    return '\r\n'.join(full[j : j + 80] for j in range(0, len(full), 80))


def ass_uudecode(text: str) -> bytes:
    """Inverse of ASS v4+ UUEncode for round-trip verification."""
    s = ''.join(text.split())
    buf = bytearray()
    n = len(s)
    i = 0
    while i < n:
        rem = n - i
        if rem >= 4:
            v0, v1, v2, v3 = ord(s[i]) - 33, ord(s[i + 1]) - 33, ord(s[i + 2]) - 33, ord(s[i + 3]) - 33
            buf.append((v0 << 2) | (v1 >> 4))
            buf.append(((v1 & 0x0F) << 4) | (v2 >> 2))
            buf.append(((v2 & 0x03) << 6) | v3)
            i += 4
        elif rem == 3:
            v0, v1, v2 = ord(s[i]) - 33, ord(s[i + 1]) - 33, ord(s[i + 2]) - 33
            buf.append((v0 << 2) | (v1 >> 4))
            buf.append(((v1 & 0x0F) << 4) | (v2 >> 2))
            i += 3
        elif rem == 2:
            v0, v1 = ord(s[i]) - 33, ord(s[i + 1]) - 33
            buf.append((v0 << 2) | (v1 >> 4))
            i += 2
        else:
            break
    return bytes(buf)


def normalize_font_key(name: str) -> str:
    return re.sub(r'[\s_\-]+', '', name.strip().lstrip('@')).lower()


def index_font_dir(font_dir: str, exact_index: dict, norm_index: dict, overwrite: bool = False):
    if not font_dir or not os.path.isdir(font_dir):
        return 0
    count = 0
    for root, _, files in os.walk(font_dir):
        for fname in sorted(files):
            fp = os.path.join(root, fname)
            ext = os.path.splitext(fname)[1].lower()
            if ext == '.ttc':
                try:
                    ttc = TTCollection(fp)
                    for idx, f in enumerate(ttc.fonts):
                        _register_font_names(f, fp, idx, exact_index, norm_index, overwrite)
                        count += 1
                except Exception:
                    continue
            elif ext in ('.ttf', '.otf'):
                try:
                    f = TTFont(fp, lazy=True)
                    _register_font_names(f, fp, None, exact_index, norm_index, overwrite)
                    f.close()
                    count += 1
                except Exception:
                    continue
    return count


def _register_font_names(font: TTFont, fp: str, fnum, exact_index: dict, norm_index: dict, overwrite: bool):
    if 'name' not in font:
        return
    for rec in font['name'].names:
        if rec.nameID in (1, 4, 6, 16):
            try:
                nm = rec.toUnicode().strip()
            except Exception:
                continue
            if not nm:
                continue
            ek = nm.lower()
            nk = normalize_font_key(nm)
            if overwrite or ek not in exact_index:
                exact_index[ek] = (fp, fnum)
            if overwrite or nk not in norm_index:
                norm_index[nk] = (fp, fnum)


def get_system_font_dirs():
    dirs = []
    if sys.platform == 'win32':
        windir = os.environ.get('WINDIR', r'C:\Windows')
        dirs.append(os.path.join(windir, 'Fonts'))
        local_app = os.environ.get('LOCALAPPDATA')
        if local_app:
            dirs.append(os.path.join(local_app, 'Microsoft', 'Windows', 'Fonts'))
    elif sys.platform == 'darwin':
        dirs.extend(['/System/Library/Fonts', '/Library/Fonts', os.path.expanduser('~/Library/Fonts')])
    else:
        dirs.extend(['/usr/share/fonts', '/usr/local/share/fonts', os.path.expanduser('~/.local/share/fonts')])
    return [d for d in dirs if os.path.isdir(d)]


def rename_font_tables(font: TTFont, new_family: str):
    """Rewrite name table to clean ASCII family/full/PostScript names for 100% cross-player matching."""
    name_table = font['name']
    subfamily = 'Regular'
    new_records = {
        1: new_family,
        2: subfamily,
        3: f'{new_family}-{subfamily}',
        4: new_family,
        6: new_family,
    }
    name_table.names = [r for r in name_table.names if r.nameID not in (1, 2, 3, 4, 6, 16, 17)]
    for nid, val in new_records.items():
        name_table.setName(val, nid, 3, 1, 0x0409)
        name_table.setName(val, nid, 1, 0, 0)


def read_ass_text(filepath: str) -> str:
    raw = Path(filepath).read_bytes()
    for enc in ('utf-8-sig', 'utf-16', 'utf-16-le', 'utf-16-be', 'gb18030', 'big5', 'shift_jis'):
        try:
            return raw.decode(enc)
        except Exception:
            continue
    return raw.decode('utf-8', errors='replace')


def subset_single_font(fp: str, fnum, chars: set, new_ascii_name: str):
    """Subset a font to the required characters with automatic fallback on quirky legacy fonts."""
    attempts = [
        dict(hinting=True, layout_features=['*']),
        dict(hinting=False, layout_features=['*']),
        dict(hinting=False, layout_features=[]),
    ]
    last_err = None
    for cfg in attempts:
        try:
            font = TTFont(fp, fontNumber=fnum) if fnum is not None else TTFont(fp)
            opts = Options()
            opts.name_IDs = ['*']
            opts.layout_features = cfg['layout_features']
            opts.hinting = cfg['hinting']
            opts.notdef_outline = True
            opts.drop_tables += ['DSIG']

            subsetter = Subsetter(options=opts)
            subsetter.populate(text=''.join(chars))
            subsetter.subset(font)

            rename_font_tables(font, new_ascii_name)
            is_otf = 'CFF ' in font or 'CFF2' in font
            buf = io.BytesIO()
            font.save(buf)
            font.close()
            font_bytes = buf.getvalue()

            # Verify valid font and cmap
            vfont = TTFont(io.BytesIO(font_bytes))
            cmap = vfont.getBestCmap() or {}
            present = sum(1 for c in chars if ord(c) in cmap)
            vfont.close()
            return font_bytes, ('.otf' if is_otf else '.ttf'), present, False
        except Exception as e:
            last_err = e

    # Fallback: embed un-subsetted single font if <= 12MB
    font = TTFont(fp, fontNumber=fnum) if fnum is not None else TTFont(fp)
    rename_font_tables(font, new_ascii_name)
    is_otf = 'CFF ' in font or 'CFF2' in font
    buf = io.BytesIO()
    font.save(buf)
    font.close()
    font_bytes = buf.getvalue()
    if len(font_bytes) > 12 * 1024 * 1024:
        raise RuntimeError(f'Subset failed ({last_err}) and full font exceeds 12MB')
    return font_bytes, ('.otf' if is_otf else '.ttf'), len(chars), True


def process_ass_file(
    input_ass: str,
    output_ass: str,
    exact_index: dict,
    norm_index: dict,
    ensure_sys_index_fn,
):
    raw_text = read_ass_text(input_ass)
    lines = raw_text.splitlines()

    if any(line.strip().lower() == '[fonts]' for line in lines):
        return {
            'input': input_ass,
            'output': output_ass,
            'skipped': True,
            'reason': 'already_has_fonts_section',
        }

    # 1. Parse [V4+ Styles]
    style_to_font = {}
    for line in lines:
        if line.startswith('Style:'):
            parts = line[6:].split(',')
            if len(parts) >= 2:
                st_name = parts[0].strip()
                fn_name = parts[1].strip().lstrip('@')
                if fn_name:
                    style_to_font[st_name] = fn_name

    # 2. Collect chars per font from Dialogue lines
    font_chars = {}
    used_styles = set()
    for line in lines:
        if not line.startswith('Dialogue:'):
            continue
        parts = line[9:].split(',', 9)
        if len(parts) < 10:
            continue
        st_raw = parts[3].strip().lstrip('*')
        used_styles.add(st_raw)
        base_font = style_to_font.get(st_raw) or style_to_font.get('Default')
        text_field = parts[9]
        cur_font = base_font
        tokens = re.split(r'(\{[^}]*\})', text_field)
        for tok in tokens:
            if tok.startswith('{') and tok.endswith('}'):
                # Ignore vector drawing blocks \p1..\p0 content later, but parse tags cleanly
                m_r = re.search(r'\\r([^\\}]*)', tok)
                if m_r:
                    rst = m_r.group(1).strip()
                    cur_font = style_to_font.get(rst, base_font) if rst else base_font
                m_fn = re.search(r'\\fn([^\\}]*)', tok)
                if m_fn:
                    fn_val = m_fn.group(1).strip().lstrip('@')
                    cur_font = fn_val if fn_val else base_font
            else:
                clean = tok.replace('\\N', '').replace('\\n', '').replace('\\h', '')
                if cur_font and clean:
                    font_chars.setdefault(cur_font, set()).update(clean)

    # Ensure actually used style fonts also have basic fallback punctuation
    for st in used_styles:
        fn = style_to_font.get(st)
        if fn and fn in font_chars:
            font_chars[fn].update(BASIC_FALLBACK_CHARS)

    # 3. Subset & encode matched fonts
    font_rename_map = {}
    embedded_blocks = []
    embedded_summary = []
    missing_fonts = []

    for orig_fn, chars in font_chars.items():
        if not chars:
            continue
        ek = orig_fn.lower()
        nk = normalize_font_key(orig_fn)
        match = exact_index.get(ek) or norm_index.get(nk)
        source_kind = 'pack'
        if not match:
            sys_exact, sys_norm = ensure_sys_index_fn()
            match = sys_exact.get(ek) or sys_norm.get(nk)
            source_kind = 'system'
        if not match:
            missing_fonts.append(orig_fn)
            continue

        fp, fnum = match
        h = hashlib.md5(orig_fn.encode('utf-8')).hexdigest()[:8].upper()
        new_ascii_name = f'AF{h}'

        try:
            font_bytes, out_ext, present, full_fallback = subset_single_font(fp, fnum, chars, new_ascii_name)
            encoded = ass_uuencode(font_bytes)
            if ass_uudecode(encoded) != font_bytes:
                raise RuntimeError(f'UUEncode round-trip verification failed for {orig_fn}')
        except Exception as fe:
            missing_fonts.append(f'{orig_fn} ({type(fe).__name__}: {fe})')
            continue

        font_rename_map[orig_fn] = new_ascii_name
        embedded_blocks.append(f'fontname: {new_ascii_name}_0{out_ext}\r\n{encoded}')
        embedded_summary.append(
            {
                'origName': orig_fn,
                'embeddedName': new_ascii_name,
                'source': source_kind,
                'chars': len(chars),
                'matchedCmap': present,
                'sizeKB': round(len(font_bytes) / 1024, 1),
                'fullFallback': full_fallback,
            }
        )

    if not embedded_blocks:
        return {
            'input': input_ass,
            'output': output_ass,
            'skipped': True,
            'reason': 'no_matching_fonts_found',
            'missingFonts': missing_fonts,
        }

    # 4. Rewrite Style lines and \fn tags with new ASCII names
    out_lines = []
    for line in lines:
        if line.startswith('Style:'):
            parts = line[6:].split(',')
            if len(parts) >= 2:
                raw_fn = parts[1].strip()
                prefix = '@' if raw_fn.startswith('@') else ''
                key = raw_fn.lstrip('@')
                if key in font_rename_map:
                    parts[1] = prefix + font_rename_map[key]
                line = 'Style:' + ','.join(parts)
        elif line.startswith('Dialogue:') and '\\fn' in line:
            def repl_fn(m):
                raw_fn = m.group(1).strip()
                prefix = '@' if raw_fn.startswith('@') else ''
                key = raw_fn.lstrip('@')
                if key in font_rename_map:
                    return '\\fn' + prefix + font_rename_map[key]
                return m.group(0)

            line = re.sub(r'\\fn([^\\}]+)', repl_fn, line)
        out_lines.append(line)

    out_lines.append('')
    out_lines.append('[Fonts]')
    for blk in embedded_blocks:
        out_lines.append(blk)

    os.makedirs(os.path.dirname(os.path.abspath(output_ass)), exist_ok=True)
    with open(output_ass, 'w', encoding='utf-8-sig', newline='') as fh:
        fh.write('\r\n'.join(out_lines) + '\r\n')

    return {
        'input': input_ass,
        'output': output_ass,
        'skipped': False,
        'outputSizeBytes': os.path.getsize(output_ass),
        'embeddedFonts': embedded_summary,
        'missingFonts': missing_fonts,
    }


_WORKER_STATE = {}


def _init_worker(fonts_dirs, no_system_fallback):
    exact_index, norm_index = {}, {}
    for d in fonts_dirs:
        index_font_dir(d, exact_index, norm_index, overwrite=False)
    _WORKER_STATE['exact_index'] = exact_index
    _WORKER_STATE['norm_index'] = norm_index
    _WORKER_STATE['no_system_fallback'] = no_system_fallback
    _WORKER_STATE['sys_exact'] = {}
    _WORKER_STATE['sys_norm'] = {}
    _WORKER_STATE['sys_loaded'] = False


def _worker_ensure_sys_index():
    if not _WORKER_STATE['sys_loaded'] and not _WORKER_STATE['no_system_fallback']:
        for sd in get_system_font_dirs():
            index_font_dir(sd, _WORKER_STATE['sys_exact'], _WORKER_STATE['sys_norm'], overwrite=False)
        _WORKER_STATE['sys_loaded'] = True
    return _WORKER_STATE['sys_exact'], _WORKER_STATE['sys_norm']


def _process_task_in_worker(task):
    try:
        return process_ass_file(
            task['input'],
            task['output'],
            _WORKER_STATE['exact_index'],
            _WORKER_STATE['norm_index'],
            _worker_ensure_sys_index,
        )
    except Exception as e:
        err_msg = f'{type(e).__name__}: {e}' if str(e) else type(e).__name__
        return {'input': task['input'], 'output': task['output'], 'error': err_msg}


def main():
    parser = argparse.ArgumentParser(description='Subset and embed fonts into ASS subtitle files.')
    parser.add_argument('--fonts-dir', action='append', required=True, help='Font directory (repeatable)')
    parser.add_argument('--manifest', help='JSON file containing list of {input, output} pairs')
    parser.add_argument('--input', help='Single input .ass file')
    parser.add_argument('--output', help='Single output .ass file')
    parser.add_argument('--no-system-fallback', action='store_true', help='Disable OS system font fallback')
    parser.add_argument('--workers', type=int, default=0, help='Parallel worker processes (0=auto)')
    args = parser.parse_args()

    exact_index, norm_index = {}, {}
    pack_font_count = 0
    for d in args.fonts_dir:
        pack_font_count += index_font_dir(d, exact_index, norm_index, overwrite=False)

    tasks = []
    if args.manifest:
        tasks = json.loads(Path(args.manifest).read_text(encoding='utf-8'))
    elif args.input and args.output:
        tasks = [{'input': args.input, 'output': args.output}]
    else:
        raise SystemExit('Either --manifest or (--input and --output) is required')

    worker_count = args.workers if args.workers > 0 else min(max(os.cpu_count() or 1, 1), 6)
    if len(tasks) >= 4 and worker_count > 1:
        with ProcessPoolExecutor(
            max_workers=min(worker_count, len(tasks)),
            initializer=_init_worker,
            initargs=(args.fonts_dir, args.no_system_fallback),
        ) as ex:
            results = list(ex.map(_process_task_in_worker, tasks))
    else:
        sys_exact, sys_norm = {}, {}
        sys_loaded = False

        def ensure_sys_index():
            nonlocal sys_loaded
            if not sys_loaded and not args.no_system_fallback:
                for sd in get_system_font_dirs():
                    index_font_dir(sd, sys_exact, sys_norm, overwrite=False)
                sys_loaded = True
            return sys_exact, sys_norm

        results = []
        for t in tasks:
            try:
                res = process_ass_file(
                    t['input'],
                    t['output'],
                    exact_index,
                    norm_index,
                    ensure_sys_index,
                )
                results.append(res)
            except Exception as e:
                err_msg = f'{type(e).__name__}: {e}' if str(e) else type(e).__name__
                results.append({'input': t['input'], 'output': t['output'], 'error': err_msg})

    report = {
        'indexedPackFonts': pack_font_count,
        'total': len(tasks),
        'succeeded': sum(1 for r in results if not r.get('skipped') and not r.get('error')),
        'skipped': sum(1 for r in results if r.get('skipped')),
        'failed': sum(1 for r in results if r.get('error')),
        'results': results,
    }
    sys.stdout.write(json.dumps(report, ensure_ascii=False))


if __name__ == '__main__':
    main()
