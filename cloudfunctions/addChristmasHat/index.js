const cloud = require('wx-server-sdk')
const axios = require('axios')
const Jimp = require('jimp')
const crypto = require('crypto')
const { fail, detectFaceRegion, buildEditPrompt, makeAlignmentPair, verifyEditAlignment, faceProtectionBox, mergeHatsOnOriginal } = require('./strict-edit');

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

// 火山方舟 (豆包 Seedream) API — Key 从云函数环境变量 ARK_API_KEY 读取, 避免明文入库
// 配置入口: 微信开发者工具 → 云开发控制台 → 云函数 → addChristmasHat → 环境变量
const ARK_API_URL = 'https://ark.cn-beijing.volces.com/api/plan/v3/images/generations';
const ARK_API_KEY = process.env.ARK_API_KEY;
// 固定使用 Agent Plan 的 Seedream 5.5 别名，避免旧环境变量仍指向旧模型。
const ARK_MODEL = 'doubao-seedream-5.5';
const ARK_HAT_CHECK_MODEL = process.env.ARK_HAT_CHECK_MODEL || 'doubao-seed-2.1-pro';
const ARK_CHECK_URL = 'https://ark.cn-beijing.volces.com/api/plan/v3/chat/completions';

// 每用户每日生成次数上限 (宽松兜底, 防接口被恶意刷量/反代滥用, 正常用户基本碰不到)
// 用量记录在云数据库 gen_usage 集合 (需在云开发控制台创建, 未创建时不限流仅告警)
const DAILY_LIMIT = 99;

function issueStepToken(payload) {
  const body = Buffer.from(JSON.stringify({ ...payload, expiresAt: Date.now() + 10 * 60 * 1000 })).toString('base64url');
  const signature = crypto.createHmac('sha256', ARK_API_KEY).update(body).digest('base64url');
  return `${body}.${signature}`;
}

function readStepToken(token, fileID, openid, expectedPhase) {
  if (typeof token !== 'string' || token.length > 20000) throw fail('INVALID_STEP_TOKEN', '处理步骤已失效，请重新生成。');
  const parts = token.split('.');
  if (parts.length !== 2) throw fail('INVALID_STEP_TOKEN', '处理步骤已失效，请重新生成。');
  const signature = crypto.createHmac('sha256', ARK_API_KEY).update(parts[0]).digest();
  const provided = Buffer.from(parts[1], 'base64url');
  if (signature.length !== provided.length || !crypto.timingSafeEqual(signature, provided))
    throw fail('INVALID_STEP_TOKEN', '处理步骤已失效，请重新生成。');
  let payload;
  try { payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')); }
  catch (_) { throw fail('INVALID_STEP_TOKEN', '处理步骤已失效，请重新生成。'); }
  if (payload.fileID !== fileID || payload.openid !== openid || payload.phase !== expectedPhase || payload.expiresAt < Date.now())
    throw fail('INVALID_STEP_TOKEN', '处理步骤已失效，请重新生成。');
  return payload;
}

exports.main = async (event, context) => {
  const { fileID, clientImage } = event;
  const phase = event.phase || 'legacy';
  const staged = phase !== 'legacy';
  const startedAt = Date.now();
  let stage = 'prepare';
  let uploadedResultID = '';
  let usageId = '';
  let usageCharged = false;
  let inputDeleted = false;
  let keepInput = false;
  const requestTimeout = (maximum, reserve = 0) => {
    const available = 55000 - (Date.now() - startedAt) - reserve;
    if (available < 1000) throw fail('EDIT_TIMEOUT', '处理时间不足，本次未生成图片，请稍后重试。');
    return Math.min(maximum, available);
  };

  try {
    if (!ARK_API_KEY) {
      throw fail('MISSING_API_KEY', '未配置 ARK_API_KEY 环境变量，请在云开发控制台为云函数 addChristmasHat 配置后重试。');
    }
    // ==========================================
    // 生成图片 (火山方舟为同步接口，直接返回结果)
    // ==========================================
    if (!fileID) {
      return {
          success: false,
          msg: `参数错误：未接收到 fileID。`
      };
    }

    if (!['legacy', 'detect', 'generate', 'finalize'].includes(phase))
      throw fail('INVALID_PHASE', '处理步骤无效，请重新生成。');

    // 每用户每日生成次数限制 (按北京时间自然日计)
    const openid = cloud.getWXContext().OPENID;
    const step = phase === 'generate' ? readStepToken(event.stepToken, fileID, openid, 'detected')
      : phase === 'finalize' ? readStepToken(event.stepToken, fileID, openid, 'generated') : null;
    const today = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
    usageId = `gen_${openid}_${today}`;
    if (phase === 'legacy' || phase === 'finalize') try {
      const db = cloud.database();
      let count = 0;
      try {
        const got = await db.collection('gen_usage').doc(usageId).get();
        count = got.data.count || 0;
      } catch (e) { /* 文档不存在, 视为今日首次 */ }

      if (count >= DAILY_LIMIT) {
        throw fail('DAILY_LIMIT_REACHED', `今日生成次数已达上限（每人每天 ${DAILY_LIMIT} 次），明天再来吧~`);
      }
      if (count === 0) {
        try {
          await db.collection('gen_usage').add({ data: { _id: usageId, count: 1 } });
        } catch (e) {
          // 并发时文档已被同时创建, 退回累加
          await db.collection('gen_usage').doc(usageId).update({ data: { count: db.command.inc(1) } });
        }
      } else {
        await db.collection('gen_usage').doc(usageId).update({ data: { count: db.command.inc(1) } });
      }
      usageCharged = true;
    } catch (e) {
      // 用量统计失败不阻塞生成 (例如 gen_usage 集合未创建)
      if (e.publicCode) throw e;
      console.warn(`用量统计失败(不影响本次生成, 建议在云开发控制台创建 gen_usage 集合): ${e.message}`);
    }

    // 1. 从云存储下载图片
    const res = await cloud.downloadFile({
      fileID: fileID,
    });
    const sourceBuffer = res.fileContent;
    let buffer = sourceBuffer;

    // 云存储文件就是用户选中的原图；只在超过模型输入大小限制时转换参考图。
    let outputSize;
    let originalImage;
    let referenceImage;
    let referenceMime;
    let imageInfo;
    try {
      console.log("Starting image processing...");
      const image = await Jimp.read(buffer);
      if (image.bitmap.width * image.bitmap.height > 40000000)
        throw fail('IMAGE_TOO_LARGE', '原图超过4000万像素，当前无法稳定处理，请选择较小的照片。');
      originalImage = image;
      if (Math.max(image.bitmap.width / image.bitmap.height, image.bitmap.height / image.bitmap.width) > 3) {
        throw fail('NO_HAT_REGION', '图片过于狭长，无法可靠进行局部加帽，请选择接近头像比例的照片。');
      }
      const { width, height } = image.bitmap;
      console.log(`Original image size: ${width}x${height}`);
      const originalIsJpeg = buffer[0] === 0xff && buffer[1] === 0xd8;
      const originalIsPng = buffer.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
      const largeForModel = width * height > 2880 * 2880;
      if (largeForModel) {
        const scale = Math.sqrt((2880*2880)/(width*height));
        referenceImage = image.clone().resize(Math.floor(width*scale),Math.floor(height*scale),Jimp.RESIZE_BICUBIC);
        if (phase === 'generate' || phase === 'legacy') buffer = await referenceImage.quality(94).getBufferAsync(Jimp.MIME_JPEG);
      } else if (phase === 'detect' || phase === 'finalize' || (buffer.length <= 30 * 1024 * 1024 && (originalIsJpeg || originalIsPng))) {
        referenceImage = image;
      } else {
        referenceImage = image.clone();
        buffer = await referenceImage.quality(92).getBufferAsync(Jimp.MIME_JPEG);
        if (buffer.length > 30 * 1024 * 1024) {
          referenceImage.scaleToFit(2048, 2048);
          buffer = await referenceImage.quality(92).getBufferAsync(Jimp.MIME_JPEG);
        }
      }
      referenceMime = referenceImage === image && originalIsPng ? 'image/png' : 'image/jpeg';
      imageInfo={input:{width:originalImage.bitmap.width,height:originalImage.bitmap.height,bytes:sourceBuffer.length},
        reference:{width:referenceImage.bitmap.width,height:referenceImage.bitmap.height,bytes:buffer.length}};
      if (clientImage && Number.isFinite(clientImage.bytes) && clientImage.bytes !== sourceBuffer.length)
        throw fail('INPUT_FILE_CHANGED', '上传文件大小与所选原图不一致，请重新选择照片。');
      // 根据输入图片宽高比计算输出尺寸
      // 端点要求: 输出面积 >= 921600 像素 (960x960); 极端宽高比时保证最短边, 避免触发维度下限
      const MIN_AREA = 960 * 960;
      const MIN_DIM = 512;
      // Seedream 5.5 图片编辑允许最多 8,294,400 像素；尽量请求与原图同尺寸。
      const MAX_AREA = 2880 * 2880;
      let outW = referenceImage.bitmap.width;
      let outH = referenceImage.bitmap.height;
      if (outW * outH > MAX_AREA) {
        const scale = Math.sqrt(MAX_AREA / (outW * outH));
        outW = Math.floor(outW * scale);
        outH = Math.floor(outH * scale);
      }
      if (Math.min(outW, outH) < MIN_DIM) {
        const scale = MIN_DIM / Math.min(outW, outH);
        outW = Math.ceil(outW * scale);
        outH = Math.ceil(outH * scale);
      }
      if (outW * outH < MIN_AREA) {
        const scale = Math.sqrt(MIN_AREA / (outW * outH));
        outW = Math.ceil(outW * scale);
        outH = Math.ceil(outH * scale);
        // 兜底: 逐像素取整仍可能差几个像素
        while (outW * outH < MIN_AREA) outW += 1;
      }
      outputSize = `${outW}x${outH}`;
      imageInfo.requested={width:outW,height:outH};
      console.log(`Output size: ${outputSize}`);
    } catch (err) {
      console.error("Image processing failed:", err);
      // 如果图片处理失败，抛出错误
      if (err.publicCode) throw err;
      throw fail('IMAGE_PREPROCESS_FAILED', '无法读取原图，请重新选择有效的 JPG 或 PNG 图片。');
    }

    // 转换为 Base64 Data URI
    // 生图参考图与最终原图保留清晰度；识别单独使用轻量副本，坐标按0~999归一化。
    const reference = referenceImage;
    const base64Image = (phase === 'generate' || phase === 'legacy')
      ? `data:${referenceMime};base64,` + buffer.toString('base64') : undefined;
    let analysisURI;
    if (phase === 'detect' || phase === 'legacy') {
      const analysisImage = reference.clone();
      if (Math.max(analysisImage.bitmap.width, analysisImage.bitmap.height) > 1280) analysisImage.scaleToFit(1280, 1280);
      const analysisBuffer = await analysisImage.quality(92).getBufferAsync(Jimp.MIME_JPEG);
      analysisURI = 'data:image/jpeg;base64,' + analysisBuffer.toString('base64');
      imageInfo.analysis = { width: analysisImage.bitmap.width, height: analysisImage.bitmap.height, bytes: analysisBuffer.length };
    }
    console.log('Image input dimensions', { pipeline: 'seedream55-low-brim-v12', model: ARK_MODEL, ...imageInfo,
      client: clientImage && { width: clientImage.width, height: clientImage.height, source: clientImage.source } });

    // 先定位原有脸部，生图时开放周边和背景，合成时保留原脸。
    stage = 'region_check';
    const region = step ? step.region : await detectFaceRegion(
      axios, ARK_CHECK_URL, ARK_HAT_CHECK_MODEL, ARK_API_KEY,
      analysisURI, requestTimeout(45000, 3000)
    );
    console.log('Face contour protection v2', {
      inputWidth: originalImage.bitmap.width, inputHeight: originalImage.bitmap.height,
      style: region.style, viewMode: region.viewMode, subjectType: region.subjectType, contourSource: region.contourSource
    });
    const finalPrompt = buildEditPrompt(region);
    if (phase === 'detect') {
      keepInput = true;
      return { success: true, status: 'DETECTED', stepToken: issueStepToken({ phase: 'detected', fileID, openid, region }) };
    }
    stage = 'generation';
    // 2. 调用火山方舟图片生成接口 (同步返回结果)
    const generateResponse = phase === 'finalize' ? null : await axios.post(
      ARK_API_URL,
      {
        model: ARK_MODEL,
        prompt: finalPrompt,
        image: [base64Image],
        size: outputSize,          // 输出尺寸跟随输入图片宽高比
        response_format: 'url',    // 返回图片 URL
        watermark: false
      },
      {
        timeout: requestTimeout(52000, 2000),
        headers: {
          'Authorization': `Bearer ${ARK_API_KEY}`,
          'Content-Type': 'application/json'
        }
      }
    );

    if (generateResponse && generateResponse.status !== 200) {
        throw new Error('API request failed');
    }

    const resultItem = generateResponse && generateResponse.data && generateResponse.data.data && generateResponse.data.data[0];
    if (phase !== 'finalize' && (!resultItem || resultItem.error || typeof resultItem.url !== 'string')) {
      throw fail('NO_EDIT_RESULT', '模型没有返回可用图片，本次未生成头像，请重试或更换照片。');
    }
    const generatedUrl = new URL(phase === 'finalize' ? step.generatedUrl : resultItem.url);
    if (generatedUrl.protocol !== 'https:' || !generatedUrl.hostname.endsWith('.volces.com')) {
      throw fail('INVALID_RESULT_URL', '图片服务返回了无法验证的下载地址，本次未采用生成结果。');
    }
    if (phase === 'generate') {
      keepInput = true;
      return { success: true, status: 'GENERATED', stepToken: issueStepToken({ phase: 'generated', fileID, openid, region, generatedUrl: generatedUrl.href }) };
    }
    stage = 'download_result';
    const downloaded = await axios.get(generatedUrl.href, {
      responseType: 'arraybuffer',
      timeout: requestTimeout(10000, 30000),
      maxContentLength: 25 * 1024 * 1024,
      maxRedirects: 0
    });
    const generated = await Jimp.read(Buffer.from(downloaded.data));
    const original = originalImage.bitmap;
    const ratioError = Math.abs((generated.bitmap.width / generated.bitmap.height) / (original.width / original.height) - 1);
    if (ratioError > 0.015) throw fail('EDIT_ALIGNMENT_FAILED', '生成结果改变了原图比例，本次未采用生成结果。');
    imageInfo.generated={width:generated.bitmap.width,height:generated.bitmap.height};
    const expected=imageInfo.requested;
    // 不把服务返回的缩略尺寸强行放大后当成高清结果。
    if(generated.bitmap.width<expected.width*0.97||generated.bitmap.height<expected.height*0.97)
      throw fail('OUTPUT_RESOLUTION_TOO_LOW','图片服务返回的分辨率低于请求尺寸，本次未采用低清结果，请重试。');
    stage = 'face_alignment';
    const alignedOriginal = referenceImage;
    if(generated.bitmap.width!==alignedOriginal.bitmap.width||generated.bitmap.height!==alignedOriginal.bitmap.height)
      generated.resize(alignedOriginal.bitmap.width, alignedOriginal.bitmap.height,Jimp.RESIZE_BICUBIC);
    const pair = await makeAlignmentPair(alignedOriginal, generated, region);
    const alignment = await verifyEditAlignment(
      axios, ARK_CHECK_URL, ARK_HAT_CHECK_MODEL, ARK_API_KEY,
      pair, region, requestTimeout(12000, 12000)
    );
    console.log('Paired alignment v4', { verdict: alignment.verdict, viewMode: region.viewMode, brimCount: alignment.brimBoxes.length, elapsedMs: Date.now() - startedAt });
    stage = 'merge';
    // 保留原片细节，仅融合帽子附近的模型结果，眉毛下方沿面部曲线保留原图。
    if(generated.bitmap.width!==original.width||generated.bitmap.height!==original.height)
      generated.resize(original.width, original.height,Jimp.RESIZE_BICUBIC);
    imageInfo.output={width:original.width,height:original.height};
    const brimBoxes=alignment.brimBoxes.map(box=>[
      box[0]*original.width/alignedOriginal.bitmap.width,box[1]*original.height/alignedOriginal.bitmap.height,
      box[2]*original.width/alignedOriginal.bitmap.width,box[3]*original.height/alignedOriginal.bitmap.height
    ]);
    console.log('Image output dimensions',{pipeline:'seedream55-low-brim-v12',...imageInfo});
    const output = originalImage;
    output.bitmap.data = mergeHatsOnOriginal(original, generated.bitmap, region, brimBoxes);
    const outputBuffer = await output.getBufferAsync(Jimp.MIME_PNG);
    requestTimeout(1000);
    stage = 'storage';
    const uploaded = await cloud.uploadFile({
      cloudPath: 'result_images/' + Date.now() + '-' + Math.random().toString(36).slice(2, 12) + '.png',
      fileContent: outputBuffer
    });
    uploadedResultID = uploaded.fileID;
    const links = await cloud.getTempFileURL({ fileList: [uploadedResultID] });
    const link = links.fileList && links.fileList[0];
    if (!link || link.status !== 0 || typeof link.tempFileURL !== 'string' || !link.tempFileURL.startsWith('https://')) {
      throw fail('RESULT_STORAGE_FAILED', '头像已处理但暂时无法读取，请稍后重试。');
    }
    const imageUrl = link.tempFileURL;
    // 生成成功后删除云存储中的输入图片, 避免存储无限累积 (失败不影响结果)
    try {
      await cloud.deleteFile({ fileList: [fileID] });
      inputDeleted = true;
    } catch (e) {
      console.warn(`删除输入图片失败(不影响结果): ${e.message}`);
    }

    return {
        success: true,
        status: 'SUCCEEDED',
        imageUrl: imageUrl,
        resultFileID: uploadedResultID,
        pipelineVersion: 'seedream55-eye-line-brim-v13',
        model: ARK_MODEL,
        imageInfo,
        subjectCount: region.subjects ? region.subjects.length : 1,
        protectedFaces: region.subjects ? region.subjects.filter(r=>r.viewMode==='FACE').map(r=>({box:r.faceBox,contour:r.faceContour})) : [],
        editMode: region.viewMode === 'MULTI' ? 'MULTI_SUBJECT_CHRISTMAS' : region.viewMode === 'REAR' ? 'REAR_VIEW_CHRISTMAS' : 'FACE_CONTOUR_CHRISTMAS',
        viewMode: region.viewMode,
        protectedFace: faceProtectionBox(region),
        protectedFaceContour: region.faceContour,
        contourSource: region.contourSource,
        subjectType: region.subjectType,
        style: region.style
    };

  } catch (error) {
    const arkError = error.response && error.response.data && error.response.data.error;
    const isTimeout = error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT';
    const timeoutCode = isTimeout ? String(stage).toUpperCase() + '_TIMEOUT' : '';
    const errCode = String(error.publicCode || (arkError && arkError.code) || timeoutCode || '');
    const status = error.response && error.response.status;
    // Axios 的原始错误可能带有鉴权请求头和照片 Base64；日志和返回均不输出它。
    console.error('头像处理失败', { pipeline: 'seedream55-low-brim-v12', stage, code: errCode || 'PROCESS_FAILED', reason: error.reason || '', status, alignment: error.alignment, elapsedMs: Date.now() - startedAt });
    if (uploadedResultID) {
      try { await cloud.deleteFile({ fileList: [uploadedResultID] }); } catch (_) {}
    }
    if (usageCharged && usageId) {
      try {
        const db = cloud.database();
        await db.collection('gen_usage').doc(usageId).update({ data: { count: db.command.inc(-1) } });
      } catch (e) { console.warn('返还失败请求次数失败', e.message); }
    }
    let msg = error.publicCode ? error.message : '图片处理服务暂时不可用，请稍后重试。';
    if (!error.publicCode) {
      if (errCode.includes('SensitiveContentDetected')) {
        msg = '图片生成服务未通过这次请求的内容审核，请更换照片后重试。';
      } else if (status === 401 || status === 403 || /Authentication|InvalidApiKey|ModelNotOpen|ModelNotFound|NotFound/.test(errCode)) {
        msg = (stage === 'region_check' || stage === 'face_alignment')
          ? '无法调用头部识别模型，请管理员检查 ARK_HAT_CHECK_MODEL 和模型权限。本次未进行图片生成。'
          : '无法调用 Seedream 5.5，请管理员检查模型权限和 ARK_API_KEY 配置。';
      } else if (status === 429 || /TooManyRequests|RateLimit/.test(errCode)) {
        msg = '请求太频繁，请稍后再试。';
      } else if (/InvalidParameter/.test(errCode)) {
        msg = '模型参数暂不兼容，请管理员检查 Seedream 5.5 模型与接口配置。';
      } else if (isTimeout) {
        const messages = {
          region_check: '脸部轮廓识别等待超时，照片本身并非因此不能使用，请稍后重试。',
          generation: 'AI 生成等待超时，照片本身并非因此不能使用，请稍后重试。',
          download_result: '生成图片下载超时，请稍后重试。',
          face_alignment: '图片已生成，但脸部位置核验等待超时，本次未采用结果，请稍后重试。'
        };
        msg = messages[stage] || '图片处理超时，请稍后重试。';
      }
    }
    return {
      success: false,
      code: errCode || 'PROCESS_FAILED',
      reason: error.reason || '',
      stage,
      pipelineVersion: 'seedream55-eye-line-brim-v13',
      msg,
      detail: { error: { code: errCode || 'PROCESS_FAILED' } }
    };
  } finally {
    if (fileID && !inputDeleted && !keepInput) {
      try { await cloud.deleteFile({ fileList: [fileID] }); }
      catch (e) { console.warn('清理输入图片失败', e.message); }
    }
  }
}
