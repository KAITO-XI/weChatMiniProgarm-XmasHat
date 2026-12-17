// 中心点以原图比例表示。切换屏幕尺寸或再次裁剪时，选区不随屏幕变化。
const clamp = (v, min, max) => Math.min(max, Math.max(min, v));

function layout(image, stage, selection) {
  const { width, height } = image;
  const ratio = selection.ratio || width / height;
  const zoom = clamp(selection.zoom, 1, 4);
  const w = Math.min(width, height * ratio) / zoom;
  const h = w / ratio;
  const x = clamp(selection.cx * width - w / 2, 0, Math.max(0, width - w));
  const y = clamp(selection.cy * height - h / 2, 0, Math.max(0, height - h));
  const scale = Math.min((stage.width - 36) / w, (stage.height - 36) / h);
  const left = (stage.width - w * scale) / 2;
  const top = (stage.height - h * scale) / 2;
  return {
    selection: { ratio: selection.ratio, zoom, cx: (x + w / 2) / width, cy: (y + h / 2) / height },
    rect: { x, y, w, h },
    frame: { left, top, width: w * scale, height: h * scale },
    photo: { left: left - x * scale, top: top - y * scale, width: width * scale, height: height * scale }
  };
}

// 保持两指中点下的原图位置不动，同时允许平移。
function gesture(start, current, view) {
  const zoom = clamp(view.selection.zoom * current.distance / start.distance, 1, 4);
  const factor = view.selection.zoom / zoom;
  return {
    ...view.selection, zoom,
    cx: view.selection.cx + (start.x - current.x * factor) / view.photo.width,
    cy: view.selection.cy + (start.y - current.y * factor) / view.photo.height
  };
}

module.exports = { layout, gesture };
