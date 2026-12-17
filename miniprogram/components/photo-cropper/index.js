const { layout, gesture } = require('./geometry');

function boxStyle({ left, top, width, height }) {
  return `left:${left}px;top:${top}px;width:${width}px;height:${height}px;`;
}

function touchPoint(touches, stage) {
  const a = touches[0], b = touches[1] || a;
  return {
    x: (a.clientX + b.clientX) / 2 - stage.left - stage.width / 2,
    y: (a.clientY + b.clientY) / 2 - stage.top - stage.height / 2,
    distance: Math.max(1, Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY))
  };
}

async function exportCrop(component, src, rect) {
  const canvas = await new Promise((resolve, reject) => {
    component.createSelectorQuery().select('#crop-export').node().exec(res => {
      if (res[0] && res[0].node) resolve(res[0].node);
      else reject(new Error('Canvas unavailable'));
    });
  });
  const { x, y, w, h } = rect;
  const scale = Math.min(1, 4096 / Math.max(w, h));
  const width = Math.max(1, Math.round(w * scale));
  const height = Math.max(1, Math.round(h * scale));
  canvas.width = width;
  canvas.height = height;
  try {
    const image = canvas.createImage();
    await new Promise((resolve, reject) => {
      image.onload = resolve;
      image.onerror = reject;
      image.src = src;
    });
    canvas.getContext('2d').drawImage(image, x, y, w, h, 0, 0, width, height);
    const path = await new Promise((resolve, reject) => {
      wx.canvasToTempFilePath({
        canvas, fileType: 'png', width, height, destWidth: width, destHeight: height,
        success: res => resolve(res.tempFilePath), fail: reject
      }, component);
    });
    // 原图文件大小不适用于新文件，云端只在字节数已知时校验。
    const size = await new Promise(resolve => wx.getFileSystemManager().stat({
      path, success: res => resolve(res.stats.size), fail: () => resolve(0)
    }));
    return { path, size, width, height };
  } finally {
    canvas.width = canvas.height = 1;
  }
}

Component({
  properties: { source: Object },
  data: {
    ratios: [
      { label: '1:1', value: 1 }, { label: '3:4', value: 3 / 4 },
      { label: '4:3', value: 4 / 3 }, { label: '原比例', value: 0 }
    ],
    ratio: 1, zoom: 100, ready: false, saving: false,
    frameStyle: '', photoStyle: '', top: 88
  },
  lifetimes: {
    ready() {
      const menu = wx.getMenuButtonBoundingClientRect();
      this.setData({ top: (menu && menu.bottom || 76) + 8 }, () => this.measure());
    }
  },
  pageLifetimes: {
    resize() { this.measure(); }
  },
  methods: {
    measure() {
      this.createSelectorQuery().select('.stage').boundingClientRect(stage => {
        if (!stage || stage.width <= 36 || stage.height <= 36) return;
        this.stage = stage;
        this.drag = null;
        this.renderCrop();
      }).exec();
    },
    onImageLoad({ detail }) {
      this.image = { width: detail.width, height: detail.height };
      this.renderCrop();
    },
    onImageError() {
      wx.showToast({ title: '照片读取失败，请重新选择', icon: 'none' });
      this.cancel();
    },
    renderCrop(selection) {
      if (!this.stage || !this.image) return;
      const previous = this.view ? this.view.selection : this.data.source.selection;
      this.view = layout(this.image, this.stage, selection || previous || { ratio: 1, zoom: 1, cx: .5, cy: .5 });
      const view = this.view;
      const update = { photoStyle: boxStyle(view.photo), zoom: Math.round(view.selection.zoom * 100) };
      const frameStyle = boxStyle(view.frame);
      if (frameStyle !== this.data.frameStyle) update.frameStyle = frameStyle;
      if (!this.data.ready || this.data.ratio !== view.selection.ratio) {
        update.ready = true;
        update.ratio = view.selection.ratio;
      }
      this.setData(update);
    },
    resetCrop(e) {
      if (!this.view || this.data.saving) return;
      const ratio = e.currentTarget.dataset.ratio;
      this.renderCrop({ ratio: ratio === undefined ? this.data.ratio : ratio, zoom: 1, cx: .5, cy: .5 });
    },
    zoomCrop(e) {
      if (this.view && !this.data.saving) {
        this.renderCrop({ ...this.view.selection, zoom: e.detail.value / 100 });
      }
    },
    startDrag({ touches }) {
      if (!this.view || this.data.saving || !touches.length) {
        this.drag = null;
        return;
      }
      this.drag = { view: this.view, count: touches.length, point: touchPoint(touches, this.stage) };
    },
    moveDrag(e) {
      if (!this.drag || this.drag.count !== e.touches.length) return this.startDrag(e);
      if (this.data.saving) return;
      this.renderCrop(gesture(this.drag.point, touchPoint(e.touches, this.stage), this.drag.view));
    },
    cancel() {
      if (!this.data.saving) this.triggerEvent('cancel');
    },
    useOriginal() {
      if (!this.image || this.data.saving) return;
      const { path, size } = this.data.source;
      this.triggerEvent('confirm', { path, size, ...this.image, selection: { ratio: 0, zoom: 1, cx: .5, cy: .5 } });
    },
    async finish() {
      if (!this.view || this.data.saving) return;
      const { rect, selection } = this.view;
      const { path, size } = this.data.source;
      if (Math.abs(rect.w - this.image.width) < .001 && Math.abs(rect.h - this.image.height) < .001) {
        this.triggerEvent('confirm', { path, size, ...this.image, selection });
        return;
      }
      this.setData({ saving: true });
      try {
        const result = await exportCrop(this, path, rect);
        this.triggerEvent('confirm', { ...result, selection });
      } catch (error) {
        console.warn('裁剪失败', error.errMsg || error.message);
        this.setData({ saving: false });
        wx.showToast({ title: '裁剪失败，请重试或使用原图', icon: 'none' });
      }
    }
  }
});
