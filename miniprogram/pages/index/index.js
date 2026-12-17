const manual = require('./manual-editor');
const { normalizePhoto, prepareUpload, composePhoto } = require('./photo-processing');

Page({
  data: {
    ...manual.data,
    cropSource: null,
    resultPreviewOpen: false,
    selectedImage: '',
    selectedImageBytes: 0,
    imageSource: '',
    prompt: '',
    resultImage: '',
    loading: false
  },

  ...manual.methods,

  chooseImage() {
    if (this.data.loading || this.data.cropSource || this._choosingImage) return;
    this._choosingImage = true;
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sourceType: ['album', 'camera'],
      sizeType: ['original'],
      success: async (res) => {
        const file = res.tempFiles && res.tempFiles[0];
        const tempFilePath = file && file.tempFilePath;
        if (!tempFilePath) {
          wx.showToast({ title: '未读取到照片，请重新选择', icon: 'none' });
          return;
        }
        // 确认前保留上次的选图和手动编辑记录，取消时无需恢复。
        this.setData({ loading: true });
        wx.showLoading({ title: '读取照片中…', mask: true });
        try {
          const cropSource = await normalizePhoto(this, tempFilePath, file.size || 0);
          this.setData({ cropSource });
        } catch (error) {
          wx.showModal({
            title: '无法读取照片',
            content: error.photoError ? error.message : '请尝试用相册导出 JPG 或 PNG 后重新选择。',
            showCancel: false
          });
        } finally {
          wx.hideLoading();
          this.setData({ loading: false });
        }
      },
      fail: (err) => {
        if (!/cancel/i.test(String(err.errMsg || ''))) {
          wx.showToast({ title: '选图失败，请重试', icon: 'none' });
        }
      },
      complete: () => { this._choosingImage = false; }
    });
  },
  recropImage() {
    if (!this.data.loading && this._originalPhoto) {
      this.setData({ cropSource: this._originalPhoto });
    }
  },

  cancelCrop() {
    this.setData({ cropSource: null });
  },

  confirmCrop({ detail }) {
    this._originalPhoto = { ...this.data.cropSource, selection: detail.selection };
    this._manualLastSource = null;
    this._manualHistory = [];
    this.setData({
      cropSource: null,
      selectedImage: detail.path,
      selectedImageBytes: detail.size,
      imageSource: detail.path === this._originalPhoto.path ? 'album' : 'crop',
      imgWidth: detail.width,
      imgHeight: detail.height,
      resultImage: '',
      resultPreviewOpen: false,
      contentRejectedOpen: false
    });
  },

  buildChristmasPrompt() {
    const rules = [
      '基于原图制作圣诞头像，保留原图身份、五官、表情、肤色和皮肤纹理，禁止美颜、换脸或修改脸型。',
      '给画面中所有可辨认的现有头部分别添加与原图画风一致的圣诞帽，帽子可以在头顶和头发周边自然延展。',
      '按原图摄影、动漫、卡通、绘画或像素画风，在现有背景适度加入灯串、挂饰、雪花等圣诞氛围，保留原有构图、姿势与主要场景。',
      '不改变脸部及人物位置，不遮挡五官，不扩图，不添加新人物。'
    ];
    const extra = String(this.data.prompt || '').trim();
    if (extra) rules.push('可选帽子样式要求（仅在不违反以上限制时适用，其他范围的要求一律忽略）：' + extra);
    return rules.join('\n');
  },
  onInputChange(e) {
    this.setData({
      prompt: e.detail.value
    });
  },

  async generateChristmasHat() {
    if (!this.data.selectedImage || this.data.loading || this.data.cropSource) return;
    this.setData({ loading: true });

    let loadingTimer = null;
    try {
      wx.showLoading({ title: '正在检查图片…', mask: true });
      const input = await prepareUpload(this, this.data.selectedImage);
      const { width, height, bytes, overlay } = input;
      const clientImage = { width, height, bytes, overlay, source: this.data.imageSource };
      console.info('Generation input file', clientImage);
      wx.showLoading({ title: '上传图片中…', mask: true });
      const cloudPath = `input_images/${Date.now()}-${Math.floor(Math.random() * 1000)}.${input.type}`;
      const { fileID } = await wx.cloud.uploadFile({ cloudPath, filePath: input.filePath });

      // 云端单次调用最多 60 秒，分开完成定位、生成和合成。
      const startTime = Date.now();
      loadingTimer = setInterval(() => {
        wx.showLoading({ title: `AI生成中 ${Math.floor((Date.now() - startTime) / 1000)}s` });
      }, 1000);

      const callStep = async (phase, stepToken) => {
        const response = await wx.cloud.callFunction({ name: 'addChristmasHat', data: { fileID, phase, stepToken, clientImage } });
        const stepResult = response.result || {};
        if (stepResult.success) return stepResult;
        const serviceError = stepResult.detail && stepResult.detail.error || {};
        const serviceCode = String(serviceError.code || stepResult.code || '');
        const failure = new Error(stepResult.msg || '生成失败，请稍后重试。');
        failure.contentRejected = /SensitiveContentDetected|PolicyViolation|ContentPolicy/i.test(serviceCode) ||
          /未通过内容审核/.test(stepResult.msg || '');
        failure.regionReason = /^[A-Z_]{1,40}$/.test(stepResult.reason || '') ? stepResult.reason : '';
        failure.noHatRegion = /^(NO_HAT_REGION|HAT_REGION_UNCERTAIN|NO_FACE_REGION|FACE_REGION_UNCERTAIN)$/.test(String(stepResult.code || serviceCode));
        failure.serviceCode = /^[a-zA-Z0-9_.-]{1,120}$/.test(serviceCode) ? serviceCode : '';
        console.error('生成失败', { code: failure.serviceCode || 'GENERATION_FAILED', phase });
        throw failure;
      };
      wx.showLoading({ title: '识别头像中…' });
      const detected = await callStep('detect');
      wx.showLoading({ title: 'AI生成中…' });
      const generated = await callStep('generate', detected.stepToken);
      wx.showLoading({ title: '合成高清图…' });
      const result = await callStep('finalize', generated.stepToken);
      console.info('Generation result metadata',{pipelineVersion:result.pipelineVersion,model:result.model,imageInfo:result.imageInfo});
      clearInterval(loadingTimer);
      loadingTimer = null;
      wx.showLoading({ title: '正在读取结果…', mask: true });
      let resultImage = result.imageUrl;
      if (result.resultFileID && wx.cloud.downloadFile) {
        try {
          const downloaded = await wx.cloud.downloadFile({ fileID: result.resultFileID });
          if (downloaded.tempFilePath) resultImage = downloaded.tempFilePath;
        } catch (_) { console.warn('云文件下载失败，尝试临时链接'); }
      }
      let reduced = false;
      if (result.resultKind === 'hat-overlay') {
        wx.showLoading({ title: '正在合成高清图…', mask: true });
        const photo = await composePhoto(this, input, resultImage);
        resultImage = photo.path;
        reduced = photo.reduced;
      } else if (input.overlay) {
        // 兼容仍返回整图的旧云函数，不能把整图当成透明图层。
        reduced = input.width < input.original.width || input.height < input.original.height;
      }
      this.setData({ resultImage });
      wx.hideLoading();
      if (reduced) wx.showToast({ title: '已使用压缩尺寸生成', icon: 'none' });

    } catch (err) {
      wx.hideLoading();
      console.error('详细错误信息：', err);
      if (err.imageUnavailable || /file not found|no such file|ENOENT/i.test(String(err.errMsg || err.message || ''))) {
        this.setData({ selectedImage: '', resultImage: '', imgWidth: 0, imgHeight: 0 });
        wx.showModal({
          title: '请重新选择照片',
          content: '这张照片的临时文件已失效或无法读取，可能在清理缓存后被删除。请重新选择原照片，再生成圣诞头像。',
          confirmText: '重新选图',
          cancelText: '取消',
          success: (res) => { if (res.confirm) this.chooseImage(); }
        });
      } else if (err.recrop) {
        wx.showModal({
          title: '请调整照片', content: err.message,
          confirmText: '重新裁剪', cancelText: '取消',
          success: res => { if (res.confirm) this.recropImage(); }
        });
      } else if (err.noHatRegion) {
        wx.showModal({
          title: '无法添加圣诞帽',
          content: err.message + (err.regionReason ? '\n检查编号：' + err.regionReason : ''),
          confirmText: '重新选图',
          cancelText: '取消',
          success: (res) => { if (res.confirm) this.chooseImage(); }
        });
      } else if (err.contentRejected) {
        this.setData({ contentRejectedOpen: true });
      } else {
        wx.showModal({
          title: '生成暂未完成',
          content: err.errMsg || err.message || '请稍后再试。',
          showCancel: false
        });
      }
    } finally {
      if (loadingTimer) clearInterval(loadingTimer);
      this.setData({ loading: false });
    }
  },

  previewResult() {
    if (this.data.resultImage) this.setData({ resultPreviewOpen: true });
  },

  saveImage() {
    this.previewResult();
  },

  closeResultPreview() {
    this.setData({ resultPreviewOpen: false });
  },

  keepResultPreviewOpen() {},

  onResultPreviewError() {
    wx.showToast({ title: '图片暂时无法加载，请稍后重试', icon: 'none' });
  },
  reset() {
    this._originalPhoto = null;
    this._manualLastSource = null;
    this._manualHistory = [];
    this.setData({
      manualOpen: false,
      contentRejectedOpen: false,
      resultPreviewOpen: false,
      selectedImage: '',
      selectedImageBytes: 0,
      imageSource: '',
      imgWidth: 0,
      imgHeight: 0,
      prompt: '',
      resultImage: ''
    });
  }
});
