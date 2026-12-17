// 选图后先统一方向和可编辑格式，AI 上传时再按实际文件大小生成独立副本。
const MAX_SIDE = 4096;
const MAX_PIXELS = 2048 * 2048;
const MAX_BYTES = 3 * 1024 * 1024;
const MIN_SIDE = 64;

function photoError(message, fields = {}) {
  return Object.assign(new Error(message), { photoError: true }, fields);
}

function imageInfo(path) {
  return new Promise((resolve, reject) => wx.getImageInfo({
    src: path, success: resolve, fail: reject
  }));
}

function byteSize(path) {
  return new Promise((resolve, reject) => wx.getFileSystemManager().stat({
    path, success: res => resolve(res.stats.size), fail: reject
  }));
}

function format(info) {
  const type = String(info.type || '').toLowerCase();
  return type === 'jpeg' ? 'jpg' : type;
}

function upright(info) {
  return !info.orientation || info.orientation === 'up';
}

function validSize({ width, height }) {
  return Number.isInteger(width) && width > 0 && Number.isInteger(height) && height > 0;
}

function canvasNode(page) {
  return new Promise((resolve, reject) => {
    page.createSelectorQuery().select('#photo-process').node().exec(res => {
      if (res[0] && res[0].node) resolve(res[0].node);
      else reject(photoError('无法启动图片处理，请重新打开小程序。'));
    });
  });
}

function load(canvas, src) {
  return new Promise((resolve, reject) => {
    const image = canvas.createImage();
    image.onload = () => resolve(image);
    image.onerror = reject;
    image.src = src;
  });
}

function save(page, canvas, fileType, quality = 1) {
  const { width, height } = canvas;
  return new Promise((resolve, reject) => wx.canvasToTempFilePath({
    canvas, fileType, quality, width, height, destWidth: width, destHeight: height,
    success: res => resolve(res.tempFilePath), fail: reject
  }, page));
}

function fit(width, height, maxSide) {
  const scale = Math.min(1, maxSide / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

// EXIF 1–8。先尝试原生解码，仍有方向标记时才使用这些变换。
const transforms = {
  up: [1, 0, 0, 1], 'up-mirrored': [-1, 0, 0, 1],
  down: [-1, 0, 0, -1], 'down-mirrored': [1, 0, 0, -1],
  'left-mirrored': [0, 1, 1, 0], right: [0, 1, -1, 0],
  'right-mirrored': [0, -1, -1, 0], left: [0, -1, 1, 0]
};

async function normalizePhoto(page, path, size) {
  const info = await imageInfo(path).catch(() => null);
  const supported = meta => meta && validSize(meta) && upright(meta) &&
    ['jpg', 'png'].includes(format(meta)) && Math.max(meta.width, meta.height) <= MAX_SIDE;
  if (supported(info)) return { path, size };
  const matrix = transforms[info && info.orientation] || transforms.up;
  const swap = matrix[0] === 0;
  const expected = info && validSize(info)
    ? fit(swap ? info.height : info.width, swap ? info.width : info.height, MAX_SIDE)
    : null;

  // 在解码超大原片到画布之前，优先让设备缩放或转换 HEIC。
  if (wx.compressImage && (!info || !upright(info) || format(info) !== 'png')) {
    try {
      const options = { src: path, quality: 98 };
      if (expected && Math.max(info.width, info.height) > MAX_SIDE) {
        options.compressedWidth = expected.width;
        options.compressedHeight = expected.height;
      }
      const normalized = await new Promise((resolve, reject) =>
        wx.compressImage({ ...options, success: res => resolve(res.tempFilePath), fail: reject }));
      const meta = await imageInfo(normalized);
      // 某些设备只清除 EXIF 标记。宽高未正确转置时改用原片和方向矩阵。
      if (supported(meta) && (!expected ||
          (Math.abs(meta.width - expected.width) <= 1 && Math.abs(meta.height - expected.height) <= 1))) {
        return { path: normalized, size: await byteSize(normalized) };
      }
    } catch (_) { /* 原生编码不可用时再尝试 Canvas。 */ }
  }
  if (!expected) throw photoError('设备无法解码这张照片，请换用 JPG 或 PNG。');
  const canvas = await canvasNode(page);
  try {
    const image = await load(canvas, path);
    const rotated = swap && info.width !== info.height &&
      image.width === info.height && image.height === info.width;
    const { width, height } = expected;
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    ctx.save();
    ctx.translate(width / 2, height / 2);
    if (!rotated) ctx.transform(...matrix, 0, 0);
    const w = swap && !rotated ? height : width;
    const h = swap && !rotated ? width : height;
    ctx.drawImage(image, -w / 2, -h / 2, w, h);
    ctx.restore();
    const output = await save(page, canvas, format(info) === 'png' ? 'png' : 'jpg', .98);
    return { path: output, size: await byteSize(output) };
  } finally {
    canvas.width = canvas.height = 1;
  }
}

function uploadSize(width, height, budget = MAX_PIXELS) {
  const short = Math.min(width, height);
  const long = Math.max(width, height);
  if (long > short * 3) {
    throw photoError('照片太长，请裁剪到 3:1 以内，或使用手动戴帽。', { recrop: true });
  }
  const scale = Math.max(MIN_SIDE / short, Math.min(1, Math.sqrt(budget / (width * height))));
  const s = Math.max(MIN_SIDE, Math.floor(short * scale));
  const l = Math.max(s, Math.min(3 * s, Math.floor(long * scale)));
  return width >= height ? { width: l, height: s } : { width: s, height: l };
}

async function inspect(path) {
  const info = await imageInfo(path);
  const resolved = info.path || path;
  let bytes;
  try { bytes = await byteSize(path); }
  catch (err) {
    if (path === resolved) throw err;
    bytes = await byteSize(resolved);
    path = resolved;
  }
  if (!validSize(info) || !Number.isSafeInteger(bytes) || bytes <= 0) {
    throw photoError('图片文件不完整，请重新选图。');
  }
  return { filePath: path, width: info.width, height: info.height, bytes, type: format(info), upright: upright(info) };
}

function allowed(file) {
  const { width, height, type, bytes } = file;
  return file.upright && (type === 'png' || type === 'jpg') && bytes <= MAX_BYTES &&
    Math.min(width, height) >= MIN_SIDE && width * height <= MAX_PIXELS &&
    Math.max(width, height) <= 3 * Math.min(width, height);
}

async function prepareUpload(page, path) {
  let original;
  try { original = await inspect(path); }
  catch (e) { throw e.photoError ? e : photoError('这张照片已失效，请重新选图。', { imageUnavailable: true }); }
  if (!original.upright) throw photoError('照片方向无法确认，请重新选图。');
  if (allowed(original)) return { ...original, overlay: false };

  const { width, height } = original;
  const target = uploadSize(width, height);
  const canvas = await canvasNode(page);
  try {
    const image = await load(canvas, original.filePath);
    // 每次从高清底图绘制，避免反复压缩。先调整 JPEG 质量，最后再降低像素数。
    const attempts = [target];
    if (target.width * target.height > 1024 * 1024) {
      attempts.push(uploadSize(width, height, 1024 * 1024));
    }
    for (const dims of attempts) {
      canvas.width = dims.width;
      canvas.height = dims.height;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, dims.width, dims.height);
      ctx.drawImage(image, 0, 0, dims.width, dims.height);
      for (const quality of [.93, .82, .68]) {
        const file = await inspect(await save(page, canvas, 'jpg', quality));
        if (allowed(file) && file.width === dims.width && file.height === dims.height) {
          return { ...file, overlay: true, original };
        }
      }
    }
    throw photoError('压缩后图片仍过大，请裁剪后重试。', { recrop: true });
  } catch (e) {
    if (e.photoError) throw e;
    throw photoError('图片转换失败，请裁剪后重试或换用 JPG、PNG。', { recrop: true });
  } finally {
    canvas.width = canvas.height = 1;
  }
}

// 云端只发回通过核验的透明帽子层。按相同比例放回本地底图，保留原脸与背景细节。
async function composePhoto(page, input, layerPath) {
  const canvas = await canvasNode(page);
  try {
    const layer = await load(canvas, layerPath);
    const width = layer.width || (layer.native && layer.native.width);
    const height = layer.height || (layer.native && layer.native.height);
    if (width !== input.width || height !== input.height) {
      throw photoError('帽子图层尺寸不匹配，无法合成。');
    }
    for (const base of [input.original, input]) {
      try {
        const { width, height, filePath } = base;
        const image = await load(canvas, filePath);
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(image, 0, 0, width, height);
        ctx.drawImage(layer, 0, 0, width, height);
        return { path: await save(page, canvas, 'png'), reduced: base === input };
      } catch (e) {
        if (base === input) throw e;
      }
    }
  } catch (e) {
    if (e.photoError) throw e;
    throw photoError('本地合成失败，请检查设备存储空间。');
  } finally {
    canvas.width = canvas.height = 1;
  }
}

module.exports = { normalizePhoto, prepareUpload, composePhoto, uploadSize };
