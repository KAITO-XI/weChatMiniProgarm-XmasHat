const { test } = require('node:test');
const assert = require('node:assert/strict');
const { uploadSize, normalizePhoto, prepareUpload, composePhoto } = require('../miniprogram/pages/index/photo-processing');

const MB = 1024 * 1024;
function device(source, sizes = [MB]) {
  const files = { original: { width: 2477, height: 2477, type: 'png', bytes: 8320129, ...source } };
  const exports = [], draws = [], matrices = [];
  const ctx = {
    drawImage(image, ...args) { draws.push([image.src, ...args]); },
    transform(...args) { matrices.push(args); },
    fillRect() {}, save() {}, restore() {}, translate() {}
  };
  const canvas = {
    getContext: () => ctx,
    createImage() {
      return {
        set src(path) {
          this.path = path;
          if (!files[path]) return this.onerror(new Error('missing'));
          Object.assign(this, files[path]);
          this.onload();
        },
        get src() { return this.path; }
      };
    }
  };
  const page = {
    createSelectorQuery: () => ({
      select() { return this; }, node() { return this; }, exec(fn) { fn([{node:canvas}]); }
    })
  };
  global.wx = {
    getImageInfo: o => files[o.src] ? o.success({ ...files[o.src], path:o.src }) : o.fail({}),
    getFileSystemManager: () => ({ stat: o => o.success({ stats:{ size:files[o.path].bytes } }) }),
    canvasToTempFilePath(o) {
      const path = 'tmp' + exports.length;
      exports.push([o.width, o.height, o.fileType, o.quality]);
      const bytes = sizes.length > 1 ? sizes.shift() : sizes[0];
      if (!bytes) return o.fail(new Error('export failed'));
      files[path] = { width:o.width, height:o.height, type:o.fileType, bytes };
      o.success({tempFilePath:path});
    }
  };
  return { files, exports, draws, matrices, page, canvas };
}

test('upload sizing covers tiny, rotated, square, long and large photos', () => {
  for (const s of [1, 5, 12, 49, 63, 64, 120, 1024, 2048, 2477, 4032, 8064]) {
    for (const l of [s, Math.ceil(s*4/3), 2*s, 3*s]) {
      const a = uploadSize(s,l), b = uploadSize(l,s);
      assert.equal(a.width,b.height);
      assert.equal(a.height,b.width);
      assert.ok(a.width >= 64 && a.height >= a.width && a.height <= 3*a.width);
      assert.ok(a.width*a.height <= 2048*2048);
    }
  }
});

test('verified small JPEG bypasses conversion without trusting filename or stale size', async () => {
  const {page, exports} = device({width:1000,height:2000,bytes:MB,type:'jpeg'});
  const input = await prepareUpload(page,'original');
  assert.equal(input.filePath,'original');
  assert.equal(input.type,'jpg');
  assert.equal(input.overlay,false);
  assert.equal(exports.length,0);
});

test('2477 square crop uses a compressed upload and composites over local source', async () => {
  const {files,page,draws,exports,canvas} = device({});
  const input = await prepareUpload(page,'original');
  assert.equal(input.bytes,MB);
  assert.equal(input.overlay,true);
  assert.equal(input.original.bytes,8320129);
  assert.deepEqual(exports[0],[2048,2048,'jpg',.93]);
  files.layer = { width:2048,height:2048 };
  const result = await composePhoto(page,input,'layer');
  assert.equal(result.reduced,false);
  assert.deepEqual(draws.slice(-2),[['original',0,0,2477,2477],['layer',0,0,2477,2477]]);
  assert.equal(canvas.width,1);
});

test('file-size retries lower quality first and only then reduce dimensions',async()=>{
  const {page,exports} = device({}, [4*MB,4*MB,4*MB,2*MB]);
  const input = await prepareUpload(page,'original');
  assert.deepEqual(exports.map(e=>e[3]),[.93,.82,.68,.93]);
  assert.equal(input.width,1024);
  assert.equal(input.bytes,2*MB);
});

test('rejects panoramas, unreadable, corrupt and oversized files before cloud upload',async()=>{
  const {page,files} = device({width:3001,height:1000},[4*MB]);
  await assert.rejects(prepareUpload(page,'original'),{recrop:true});
  await assert.rejects(prepareUpload(page,'missing'),{imageUnavailable:true});
  files.original.width = 1000;
  await assert.rejects(prepareUpload(page,'original'),{recrop:true});
  files.original.bytes = 0;
  await assert.rejects(prepareUpload(page,'original'),{photoError:true});
});

test('HEIC can be converted by device before decoding a 48MP photo on canvas',async()=>{
  const {page,files,exports} = device({width:8000,height:6000,type:'heic'});
  files.normalized={width:4096,height:3072,type:'jpeg',orientation:'up',bytes:5*MB};
  wx.compressImage = o => {
    assert.equal(o.compressedWidth,4096);
    assert.equal(o.compressedHeight,3072);
    o.success({tempFilePath:'normalized'});
  };
  const selected=await normalizePhoto(page,'original',20*MB);
  assert.equal(selected.path,'normalized');
  assert.equal(exports.length,0);
  const input=await prepareUpload(page,selected.path);
  assert.ok(input.width*input.height<=2048*2048);
});

test('EXIF rotation and mirroring are baked into the editable file',async()=>{
  const {page,files,matrices} = device({width:3000,height:2000,type:'jpeg',orientation:'right'});
  const photo=await normalizePhoto(page,'original',MB);
  assert.deepEqual(matrices[0],[0,1,-1,0,0,0]);
  assert.equal(files[photo.path].width,2000);
  assert.equal(files[photo.path].height,3000);
  files.original.orientation='up-mirrored';
  await normalizePhoto(page,'original',MB);
  assert.deepEqual(matrices[1],[-1,0,0,1,0,0]);
});

test('local export retries once at upload size and never displays an unmerged layer',async()=>{
  const {page,files}=device({},[MB,0,MB]);
  const input=await prepareUpload(page,'original');
  files.layer={width:2048,height:2048};
  const result=await composePhoto(page,input,'layer');
  assert.equal(result.reduced,true);
  assert.notEqual(result.path,'layer');
  files.layer.width=2047;
  await assert.rejects(composePhoto(page,input,'layer'),{photoError:true});
});
