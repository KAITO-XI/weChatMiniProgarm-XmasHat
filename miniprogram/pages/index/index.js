const manual = require('./manual-editor');

Page({
  data: {
    ...manual.data,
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
    if (this.data.loading || this._choosingImage) return;
    this._choosingImage = true;
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sourceType: ['album', 'camera'],
      sizeType: ['original'], // 直接选择原图，预览与上传均使用此文件，不经过头像裁剪。
      success: (res) => {
        const file = res.tempFiles && res.tempFiles[0];
        const tempFilePath = file && file.tempFilePath;
        if (!tempFilePath) {
          wx.showToast({ title: '未读取到照片，请重新选择', icon: 'none' });
          return;
        }
        this._manualLastSource = null;
        this.setData({
          selectedImage: tempFilePath,
          selectedImageBytes: Number.isFinite(file.size) ? file.size : 0,
          imageSource: 'album',
          resultImage: '',
          resultPreviewOpen: false,
          manualOpen: false,
          contentRejectedOpen: false,
          imgWidth: 0,
          imgHeight: 0
        });
        wx.getImageInfo({
          src: tempFilePath,
          success: (info) => {
            // 后返回的旧图片信息不能覆盖新选中的图片。
            if (this.data.selectedImage !== tempFilePath) return;
            this.setData({ imgWidth: info.width, imgHeight: info.height });
            console.info('Selected original image', { width: info.width, height: info.height });
          }
        });
      },
      fail: (err) => {
        if (!/cancel/i.test(String(err.errMsg || ''))) {
          wx.showToast({ title: '选图失败，请重试', icon: 'none' });
        }
      },
      complete: () => { this._choosingImage = false; }
    });
  },
  previewSelectedImage() {
    if (!this.data.selectedImage || this.data.loading) return;
    wx.previewImage({ urls: [this.data.selectedImage] });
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
    if (!this.data.selectedImage || this.data.loading) return;
    this.setData({ loading: true });

    // 生成耗时与图片大小/网络相关, 固定预估不准, 改为显示实际已用时间
    let loadingTimer = null;

    try {
      wx.showLoading({ title: '上传图片中...' });
      
      // 预览可能仍有缓存，但临时文件已被清理。上传前重新解析并检查真实文件。
      const sourceImage = this.data.selectedImage;
      const input = await new Promise((resolve,reject)=>{
        wx.getImageInfo({src:sourceImage,success:info=>{
          // 优先上传选择器返回的原文件；只有该文件不可读时才用getImageInfo的解析路径。
          const candidates=[sourceImage,info.path].filter((p,i,a)=>p&&a.indexOf(p)===i);
          const attempt=index=>{
            if(index>=candidates.length){reject({imageUnavailable:true});return;}
            wx.getFileSystemManager().access({path:candidates[index],success:()=>resolve({filePath:candidates[index],width:info.width,height:info.height}),fail:()=>attempt(index+1)});
          };attempt(0);
        },fail:()=>reject({imageUnavailable:true})});
      });
      const filePath=input.filePath;
      console.info('Generation input file',{width:input.width,height:input.height,bytes:this.data.selectedImageBytes||undefined,source:this.data.imageSource||'unknown'});
      // 1. 上传图片到云存储
      const sourceType = (sourceImage.match(/\.(jpe?g|png)(?:\?|$)/i) || [])[1];
      const extension = sourceType && /^png$/i.test(sourceType) ? 'png' : 'jpg';
      const cloudPath = `input_images/${Date.now()}-${Math.floor(Math.random() * 1000)}.${extension}`;
      const uploadRes = await wx.cloud.uploadFile({
        cloudPath: cloudPath,
        filePath: filePath,
      });
      
      const fileID = uploadRes.fileID;

      // 2. 获取临时访问链接 (供 AI API 读取)
      // const urlRes = await wx.cloud.getTempFileURL({
      //   fileList: [fileID]
      // });
      // const tempFileURL = urlRes.fileList[0].tempFileURL;
      
      // console.log('Image uploaded to:', tempFileURL);

      // 云端单次调用最多 60 秒，分开完成定位、生成和合成。
      const startTime = Date.now();
      wx.showLoading({ title: 'AI生成中 0s' });
      loadingTimer = setInterval(() => {
        wx.showLoading({ title: `AI生成中 ${Math.floor((Date.now() - startTime) / 1000)}s` });
      }, 1000);

      const clientImage={width:input.width,height:input.height,bytes:this.data.selectedImageBytes||undefined,source:this.data.imageSource||'unknown'};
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
      // 下载云存储的完整文件后再预览/保存，避免预览路径与实际下载路径不一致。
      let resultImage=result.imageUrl;
      if(result.resultFileID&&wx.cloud.downloadFile){
        wx.showLoading({title:'正在读取完整图片…'});
        try{const downloaded=await wx.cloud.downloadFile({fileID:result.resultFileID});if(downloaded.tempFilePath)resultImage=downloaded.tempFilePath;}
        catch(_){console.warn('Full cloud image download unavailable; using original result URL');}
      }
      this.setData({resultImage});
      wx.getImageInfo({src:resultImage,success:info=>console.info('Preview file dimensions',{width:info.width,height:info.height})});
      wx.hideLoading();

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
    this._manualLastSource = null;
    this._manualHistory = [];
    this.setData({
      manualOpen: false,
      contentRejectedOpen: false,
    resultPreviewOpen: false,
    selectedImage: '',
      prompt: '',
      resultImage: ''
    });
  }
});
