const test = require('node:test');
const assert = require('node:assert/strict');
const { layout, gesture } = require('../miniprogram/components/photo-cropper/geometry');
const image = { width: 1600, height: 900 };
const stage = { left: 20, top: 120, width: 336, height: 420 };
const centered = { cx: .5, cy: .5, ratio: 1, zoom: 1 };

test('crop rectangle is bounded and maps exactly to the visible frame', () => {
  for (const ratio of [0, 1, 3/4, 4/3]) {
    for (const zoom of [.5, 1, 1.39, 5]) {
      for (const cx of [-1, .5, 2]) {
        const { rect, photo, frame } = layout(image, stage, { ratio, zoom, cx, cy: 1 - cx });
        assert.ok(rect.x >= 0 && rect.y >= 0);
        assert.ok(rect.x + rect.w <= image.width + 1e-6);
        assert.ok(rect.y + rect.h <= image.height + 1e-6);
        assert.ok(Math.abs(rect.w / rect.h - (ratio || 16/9)) < 1e-6);
        const scale = photo.width / image.width;
        assert.ok(Math.abs(photo.left + rect.x * scale - frame.left) < 1e-6);
        assert.ok(Math.abs(photo.top + rect.y * scale - frame.top) < 1e-6);
        assert.ok(Math.abs(rect.w * scale - frame.width) < 1e-6);
        assert.ok(Math.abs(rect.h * scale - frame.height) < 1e-6);
      }
    }
  }
});

test('a pinch keeps the source point under the moving midpoint', () => {
  const view = layout(image, stage, centered);
  const a = { x: 30, y: 20, distance: 40 }, b = { x: 18, y: 5, distance: 80 };
  const next = layout(image, stage, gesture(a, b, view));
  assert.equal(next.selection.zoom, 2);
  assert.equal(next.rect.w, 450);
  assert.ok(Math.abs(next.selection.cx + b.x / next.photo.width - (.5 + a.x / view.photo.width)) < 1e-6);
  assert.ok(Math.abs(next.selection.cy + b.y / next.photo.height - (.5 + a.y / view.photo.height)) < 1e-6);
});

let page, component;
global.Page = config => { page = config; };
global.Component = config => { component = config; };
require('../miniprogram/pages/index/index');
require('../miniprogram/components/photo-cropper/index');
function setData(patch, callback) {
  Object.assign(this.data, patch);
  if (callback) callback();
}
function open(source) {
  const editor = {
    ...component.methods, data: { ...component.data, source }, stage, setData,
    triggerEvent(name, detail) { this.result = { name, detail }; }
  };
  editor.onImageLoad({ detail: image });
  return editor;
}
const source = { path: 'original.jpg', size: 5000 };
test('original and unchanged crops bypass canvas and keep the file size', async () => {
  const editor = open(source);
  editor.useOriginal();
  assert.equal(editor.result.detail.path, source.path);
  editor.resetCrop({ currentTarget: { dataset: { ratio: 0 } } });
  await editor.finish();
  assert.equal(editor.result.detail.path, source.path);
  assert.equal(editor.result.detail.size, source.size);
});

test('selection, crop, re-edit, cancel, manual edit and AI use the confirmed file', async () => {
  const p = { ...page, data: { ...page.data }, setData };
  const canvas = {
    createImage() { return { set src(v) { assert.equal(v, source.path); this.onload(); } }; },
    getContext() { return { drawImage(_, ...args) { assert.deepEqual(args, [350, 0, 900, 900, 0, 0, 900, 900]); } }; }
  };
  const uploads = [], phases = [];
  global.wx = {
    chooseMedia(opts) {
      opts.success({ tempFiles: [{ tempFilePath: source.path, size: source.size }] });
      opts.complete();
    },
    getWindowInfo: () => ({ statusBarHeight: 24 }),
    getFileSystemManager: () => ({
      stat: o => o.success({ stats: { size: 3000 } }), access: o => o.success()
    }),
    canvasToTempFilePath: o => o.success({ tempFilePath: 'crop.png' }),
    getImageInfo: o => o.success({ width: 900, height: 900, path: o.src, type: 'png' }),
    showLoading() {}, hideLoading() {},
    cloud: {
      async uploadFile(opts) { uploads.push(opts.filePath); return { fileID: 'test' }; },
      async callFunction({ data }) {
        phases.push(data.phase);
        assert.equal(data.clientImage.bytes, 3000);
        return { result: { success: true, stepToken: 'stub', imageUrl: 'result.png' } };
      }
    }
  };
  p.chooseImage();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(p.data.cropSource, source);
  assert.equal(p.data.selectedImage, '');
  const editor = open(p.data.cropSource);
  editor.createSelectorQuery = () => ({
    select() { return this; }, node() { return this; }, exec(fn) { fn([{ node: canvas }]); }
  });
  await editor.finish();
  assert.equal(editor.result.name, 'confirm');
  p.confirmCrop(editor.result);
  assert.equal(p.data.selectedImage, 'crop.png');
  assert.equal(p.data.imgWidth, 900);
  p.recropImage();
  assert.equal(p.data.cropSource.path, source.path);
  assert.deepEqual(p.data.cropSource.selection, centered);
  await p.generateChristmasHat();
  assert.deepEqual(uploads, []);
  p.cancelCrop();
  assert.equal(p.data.selectedImage, 'crop.png');
  p.measureManualStage = () => {};
  p.openManualEditor();
  assert.equal(p.data.manualSource, 'crop.png');
  p.closeManualEditor();
  await p.generateChristmasHat();
  assert.deepEqual(uploads, ['crop.png']);
  assert.deepEqual(phases, ['detect', 'generate', 'finalize']);
  p.reset();
  assert.equal(p._originalPhoto, null);
});
