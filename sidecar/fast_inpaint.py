"""快速去字幕：精确文字像素检测 + OpenCV inpaint (Telea) + 羽化 alpha 混合。

旧版用整块实心矩形作 mask → inpaint 整个 box → 把背景纹理也重建掉，形成模糊涂抹带，
且 inpaint 面积大（~5 万 px/帧）速度慢（~3 FPS）。

新版：对每个区域，第一遍用整段帧的时间中值估计背景（字幕换句，中值滤掉文字），
第二遍逐帧用"双阈值迟滞 + 局部对比"检测真实文字像素（与 STTN sidecar 同一算法），
只对文字像素 inpaint → 背景纹理原样保留（无涂抹带）、inpaint 面积极小（更快）。
文字面积过小（静态 logo / 检测失败）时回退到整块矩形 inpaint，保证不残留。

用法: python fast_inpaint.py --input <视频> --output <输出> --regions <json文件>
                              [--pad 6] [--feather 9] [--radius 4] [--workdir <临时目录>]
regions json: [{"x":..,"y":..,"w":..,"h":..,"start":<秒>,"end":<秒>}, ...]
                start/end 缺省或 0 表示该区域全片擦除。
进度: 每秒向 stderr 写一行 JSON {"progress": <0-100>}
"""
import os, sys, json, time, subprocess, argparse, tempfile, shutil
os.environ.setdefault('PYTHONUTF8', '1')
import cv2
import numpy as np


def _log(msg: str) -> None:
    sys.stderr.write(msg + '\n')
    sys.stderr.flush()


def _progress(pct: float) -> None:
    sys.stderr.write(json.dumps({'progress': round(pct, 1)}) + '\n')
    sys.stderr.flush()


def _ffmpeg_path() -> str:
    base = os.path.dirname(os.path.abspath(__file__))
    ext = '.exe' if sys.platform == 'win32' else ''
    for cand in (
        os.path.join(base, '..', 'resources', f'ffmpeg{ext}'),
        os.path.join(base, '..', '..', 'resources', f'ffmpeg{ext}'),
        os.path.join(os.path.dirname(sys.executable), f'ffmpeg{ext}'),
    ):
        p = os.path.normpath(cand)
        if os.path.isfile(p):
            return p
    return 'ffmpeg'


def _detect_text_mask(patch, bg, sub, k3,
                      std_k: float = 0.7, loc_thr: int = 6, lo_q: int = 50,
                      dilate_it: int = 1, min_cc: int = 10):
    """在 patch(bgr) 内检测文字像素，返回 uint8 0/255 mask（与 patch 同尺寸）。

    算法（与 sttn_sidecar._build_text_masks 一致）：高阈值种子 + 低阈值候选 + 局部对比，
    候选集中只保留与种子 8 连通的分量（区域生长），精准覆盖文字含抗锯齿边缘，不成片侵入背景。
    """
    diff = np.abs(patch.astype(np.float32) - bg.astype(np.float32)).max(axis=2)
    rough_thr = max(28.0, float(diff.mean() + diff.std() * 2.0))
    bg_px = diff[diff < rough_thr]
    if bg_px.size > 50:
        b_mean, b_std = float(bg_px.mean()), float(bg_px.std())
        thr_lo = max(3.0, float(np.percentile(bg_px, lo_q)) + 1.0)
    else:
        b_mean, b_std = float(diff.mean()), float(diff.std())
        thr_lo = 3.0
    thr_hi = max(12.0, b_mean + b_std * std_k)
    gray = cv2.cvtColor(patch, cv2.COLOR_BGR2GRAY)
    gblur = cv2.GaussianBlur(gray, (0, 0), 11)
    loc = np.abs(gray.astype(np.int16) - gblur.astype(np.int16)) > loc_thr
    seed = ((diff > thr_hi) | loc) & sub
    cand = ((diff > thr_lo) | loc) & sub
    tm = np.zeros_like(cand, dtype=np.uint8)
    if np.any(seed):
        nlab, lab, lstats, _ = cv2.connectedComponentsWithStats(cand.astype(np.uint8), connectivity=8)
        for li in range(1, nlab):
            if lstats[li, cv2.CC_STAT_AREA] < min_cc:
                continue
            if np.any(seed & (lab == li)):
                tm[lab == li] = 1
    tm = cv2.morphologyEx(tm, cv2.MORPH_CLOSE, k3)
    tm = cv2.dilate(tm, k3, iterations=dilate_it)
    return (tm * 255).astype(np.uint8)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument('--input', required=True)
    ap.add_argument('--output', required=True)
    ap.add_argument('--regions', required=True, help='regions json 文件路径')
    ap.add_argument('--pad', type=int, default=6)      # 检测 bbox 外扩（覆盖描边/光晕）
    ap.add_argument('--feather', type=int, default=9)   # 羽化核大小（奇数）
    ap.add_argument('--radius', type=int, default=4)    # inpaint 半径
    ap.add_argument('--workdir', default='')
    args = ap.parse_args()

    with open(args.regions, 'r', encoding='utf-8-sig') as f:
        regions = json.load(f)
    if not regions:
        _log('no regions')
        return 2

    FF = _ffmpeg_path()
    cap = cv2.VideoCapture(args.input)
    if not cap.isOpened():
        _log('cannot open input: ' + args.input)
        return 2
    fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
    total = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
    W = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH))
    H = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
    if W <= 0 or H <= 0 or total <= 0:
        total = 0
        while True:
            r, _ = cap.read()
            if not r:
                break
            total += 1
        cap.release()
        cap = cv2.VideoCapture(args.input)
        W = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH))
        H = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
        fps = cap.get(cv2.CAP_PROP_FPS) or 30.0

    pad = max(0, int(args.pad))
    feather = max(3, int(args.feather))
    if feather % 2 == 0:
        feather += 1
    radius = max(1, int(args.radius))
    k3 = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3))

    # 预处理区域：检测 bbox = 原始框 + pad（覆盖描边/光晕），并记录背景估计外扩区
    prepped = []
    for r in regions:
        x = max(0, int(r.get('x', 0))); y = max(0, int(r.get('y', 0)))
        w = max(1, int(r.get('w', 0))); h = max(1, int(r.get('h', 0)))
        if x >= W or y >= H:
            continue
        dx = max(0, x - pad); dy = max(0, y - pad)
        dx2 = min(W, x + w + pad); dy2 = min(H, y + h + pad)
        dw, dh = dx2 - dx, dy2 - dy
        if dw <= 0 or dh <= 0:
            continue
        ex_y = max(20, int(dh * 0.6)); ex_x = max(10, int(dw * 0.15))
        bx0 = max(0, dx - ex_x); bx1 = min(W, dx2 + ex_x)
        by0 = max(0, dy - ex_y); by1 = min(H, dy2 + ex_y)
        start = float(r.get('start', 0) or 0)
        end = float(r.get('end', 0) or 0)
        timed = end > 0 and end > start
        solid = np.zeros((H, W), np.uint8)
        cv2.rectangle(solid, (dx, dy), (dx2 - 1, dy2 - 1), 255, -1)
        prepped.append({
            'dx': dx, 'dy': dy, 'dw': dw, 'dh': dh,
            'bx0': bx0, 'by0': by0, 'bx1': bx1, 'by1': by1,
            'start': start, 'end': end, 'timed': timed,
            'solid': solid, 'bg': None, 'samples': [],
        })

    if not prepped:
        cap.release()
        _log('no valid regions')
        return 2

    # ---- Pass 1: 收集每个区域生效帧的外扩裁剪，计算时间中值背景 ----
    # 已知 total 时均匀采样（≤400 帧/区域）控内存；外扩裁剪再降采样到宽≤400。
    stride = max(1, total // 400) if total > 0 else 1
    MAX_W = 400
    _log(f'[fast] pass1 估计背景: {len(prepped)} 区域, stride={stride}, total={total}')
    cap.set(cv2.CAP_PROP_POS_FRAMES, 0)
    fn = 0
    while True:
        ret, frame = cap.read()
        if not ret:
            break
        t = fn / fps
        if fn % stride == 0:
            for p in prepped:
                if p['timed'] and not (p['start'] - 1e-3 <= t <= p['end'] + 1e-3):
                    continue
                crop = frame[p['by0']:p['by1'], p['bx0']:p['bx1'], :]
                if crop.size == 0:
                    continue
                bww = p['bx1'] - p['bx0']; bhh = p['by1'] - p['by0']
                sc = min(1.0, MAX_W / bww)
                if sc < 1.0:
                    crop = cv2.resize(crop, (max(1, int(bww * sc)), max(1, int(bhh * sc))),
                                      cv2.INTER_AREA)
                p['samples'].append(crop.astype(np.float32))
        fn += 1
    for p in prepped:
        if len(p['samples']) >= 2:
            stack = np.stack(p['samples'], axis=0)
            bg_small = np.median(stack, axis=0).astype(np.uint8)
            del stack
            bww = p['bx1'] - p['bx0']; bhh = p['by1'] - p['by0']
            bg_full = cv2.resize(bg_small, (bww, bhh), cv2.INTER_LINEAR)
            oy, ox = p['dy'] - p['by0'], p['dx'] - p['bx0']
            p['bg'] = bg_full[oy:oy + p['dh'], ox:ox + p['dw']]
        p['samples'] = None
    cap.set(cv2.CAP_PROP_POS_FRAMES, 0)
    n_bg = sum(1 for p in prepped if p['bg'] is not None)
    _log(f'[fast] pass1 完成: {n_bg}/{len(prepped)} 区域获得背景估计')

    # ---- Pass 2: 逐帧检测文字 + inpaint + 编码 ----
    workdir = args.workdir or tempfile.mkdtemp(prefix='fastinp_')
    os.makedirs(workdir, exist_ok=True)
    ff_cmd = [
        FF, '-y',
        '-f', 'rawvideo', '-pix_fmt', 'bgr24', '-s', f'{W}x{H}', '-r', f'{fps}',
        '-i', 'pipe:0',
        '-i', args.input,
        '-map', '0:v', '-map', '1:a?',
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '192k', '-shortest', '-movflags', '+faststart',
        '-loglevel', 'error',
        args.output,
    ]
    proc = subprocess.Popen(ff_cmd, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    t0 = time.time()
    last_prog = -1.0
    frame_no = 0
    min_area_ratio = 0.03
    try:
        while True:
            ret, frame = cap.read()
            if not ret:
                break
            t_sec = frame_no / fps
            active = None
            for p in prepped:
                if p['timed'] and not (p['start'] - 1e-3 <= t_sec <= p['end'] + 1e-3):
                    continue
                if p['bg'] is not None:
                    patch = frame[p['dy']:p['dy'] + p['dh'], p['dx']:p['dx'] + p['dw']]
                    sub = np.ones((p['dh'], p['dw']), np.uint8)
                    tm = _detect_text_mask(patch, p['bg'], sub, k3)
                    if int((tm > 0).sum()) < p['dw'] * p['dh'] * min_area_ratio:
                        rm = p['solid']  # 检测失败/静态 logo → 回退整块
                    else:
                        rm = np.zeros((H, W), np.uint8)
                        rm[p['dy']:p['dy'] + p['dh'], p['dx']:p['dx'] + p['dw']] = tm
                else:
                    rm = p['solid']
                active = rm if active is None else cv2.bitwise_or(active, rm)
            if active is not None and np.any(active):
                # 只在 mask 的 bbox（含边距）内 inpaint + 羽化，避免整帧计算
                ys, xs = np.where(active > 0)
                by0, by1 = int(ys.min()), int(ys.max()) + 1
                bx0, bx1 = int(xs.min()), int(xs.max()) + 1
                margin = max(20, feather + radius * 2 + 4)
                by0 = max(0, by0 - margin); by1 = min(H, by1 + margin)
                bx0 = max(0, bx0 - margin); bx1 = min(W, bx1 + margin)
                sub_frame = frame[by0:by1, bx0:bx1]
                sub_mask = active[by0:by1, bx0:bx1]
                inp = cv2.inpaint(sub_frame, sub_mask, radius, cv2.INPAINT_TELEA)
                alpha = cv2.GaussianBlur(sub_mask, (feather, feather), 0).astype(np.float32) / 255.0
                a3 = alpha[..., None]
                frame[by0:by1, bx0:bx1] = (
                    sub_frame.astype(np.float32) * (1 - a3)
                    + inp.astype(np.float32) * a3
                ).astype(np.uint8)
            proc.stdin.write(frame.tobytes())
            frame_no += 1
            if total > 0:
                pct = frame_no / total * 100.0
                if pct - last_prog >= 1.0:
                    last_prog = pct
                    _progress(pct)
    finally:
        cap.release()
        try:
            proc.stdin.close()
        except Exception:
            pass
        code = proc.wait()
        shutil.rmtree(workdir, ignore_errors=True)

    if code != 0:
        _log(f'ffmpeg encode failed code={code}')
        return code

    _progress(100.0)
    _log(f'fast inpaint done: {frame_no} frames in {time.time()-t0:.1f}s')
    return 0


if __name__ == '__main__':
    sys.exit(main())
