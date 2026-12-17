const HATS=require('./hat-library');
const Math2D=require('./manual-math');
const CATEGORIES=['全部','收藏','经典','可爱','趣味','冬日彩色'];
const defaultHat=(id=HATS[0].id)=>({id,x:0.5,y:0.28,width:0.4,angle:0,flip:1,squash:1,skew:0});
const point=t=>({x:t.clientX===undefined?t.pageX:t.clientX,y:t.clientY===undefined?t.pageY:t.clientY});
const midpoint=(a,b)=>({x:(a.x+b.x)/2,y:(a.y+b.y)/2});
const distance=(a,b)=>Math.hypot(a.x-b.x,a.y-b.y);
const angle=(a,b)=>Math.atan2(b.y-a.y,b.x-a.x)*180/Math.PI;
function assetFor(hat){return hat&&HATS.find(h=>h.id===hat.id);}
function presentation(hat){
  const asset=assetFor(hat);
  if(!asset)return {manualHat:null,manualHatSrc:'',manualHatStyle:'',manualControlStyle:'',selectedHatId:''};
  const m=Math2D.matrix(hat),control=Math2D.matrix({...hat,flip:1}),height=hat.width*asset.height/asset.width;
  const bounds=`left:${hat.x*100}%;top:${hat.y*100}%;width:${hat.width*100}%;height:${height*100}%;`;
  const transform=matrix=>`transform:translate(-50%,-50%) matrix(${matrix.a},${matrix.b},${matrix.c},${matrix.d},0,0);`;
  return {manualHat:hat,manualHatSrc:asset.src,selectedHatId:hat.id,
    manualHatStyle:bounds+transform(m),manualControlStyle:bounds+transform(control),
    manualAngle:Math.round(hat.angle),manualSquash:Math.round(hat.squash*100),manualSkew:Math.round(hat.skew)};
}
function loadCanvasImage(canvas,src){return new Promise((resolve,reject)=>{const img=canvas.createImage();img.onload=()=>resolve(img);img.onerror=reject;img.src=src;});}
module.exports={
  data:{manualOpen:false,manualSource:'',manualHat:null,manualHatSrc:'',manualHatStyle:'',manualControlStyle:'',manualExporting:false,
    manualDrawerExpanded:false,manualPerspectiveOpen:false,manualCategory:'全部',manualCategories:CATEGORIES,
    manualHats:HATS,manualQuickHats:HATS.slice(0,6),selectedHatId:'',manualCanUndo:false,manualTop:88,
    manualAngle:0,manualSquash:100,manualSkew:0,contentRejectedOpen:false,
    manualClipReady:false,manualClipStyle:'',manualPaintStageStyle:'',manualLayers:[],manualLayerCount:0,manualActiveKey:''},
  methods:{
    openManualEditor(){
      if(this.data.loading||this.data.manualExporting||!this.data.selectedImage)return;
      let top=88;
      try{const info=wx.getWindowInfo?wx.getWindowInfo():wx.getSystemInfoSync();top=(info.statusBarHeight||24)+48;}catch(_){}
      const resume=this._manualLastSource===this.data.selectedImage;
      if(!resume){
        this._manualHistory=[];this._manualNextKey=0;
        const first={...defaultHat(),key:'hat-'+(++this._manualNextKey)};
        this._manualLayers=[first];this._manualActiveKey=first.key;
      }
      if(!this._manualLayers)this._manualLayers=[];
      this._manualLastSource=this.data.selectedImage;
      this._manualGesture=null;
      this._manualImageSize=this.data.imgWidth>0&&this.data.imgHeight>0?{width:this.data.imgWidth,height:this.data.imgHeight}:null;
      this.setData({manualClipReady:false,manualOpen:true,manualSource:this.data.selectedImage,contentRejectedOpen:false,resultPreviewOpen:false,
        manualDrawerExpanded:false,manualPerspectiveOpen:false,manualCategory:'全部',manualHats:HATS,manualQuickHats:HATS.slice(0,6),
        manualCanUndo:!!(this._manualHistory&&this._manualHistory.length),manualTop:top},()=>{this.manualSyncLayers();this.measureManualStage();if(!resume)this.applyManualAvatarDefault();});
    },
    closeManualEditor(){if(!this.data.manualExporting){this._manualGesture=null;this.setData({manualOpen:false,manualDrawerExpanded:false});}},
    measureManualStage(){
      this.createSelectorQuery().select('.manual-stage').boundingClientRect(rect=>{
        if(rect&&rect.width>0&&rect.height>0){this._manualRect=rect;this.updateManualClip();}
      }).exec();
    },
    updateManualClip(){
      const rect=this._manualRect,size=this._manualImageSize;
      if(!rect||!size)return;
      // 仅裁切帽子的绘制层；选框与手柄保持在完整编辑区域，便于继续调整。
      const fit=Math2D.fitImage(size.width,size.height,rect.width,rect.height);
      this.setData({manualClipReady:true,
        manualClipStyle:`left:${fit.x}px;top:${fit.y}px;width:${fit.width}px;height:${fit.height}px;`,
        manualPaintStageStyle:`left:${-fit.x}px;top:${-fit.y}px;width:${rect.width}px;height:${rect.height}px;`});
    },
    onManualImageLoad(e){
      const size=e&&e.detail;
      if(size&&Number.isFinite(size.width)&&Number.isFinite(size.height)&&size.width>0&&size.height>0)
        this._manualImageSize={width:size.width,height:size.height};
      this.measureManualStage();
    },
    onResize(){if(this.data.manualOpen)this.measureManualStage();},
    keepManualOpen(){},
    onManualImageError(){wx.showToast({title:'原照片已失效，请退出后重新选图',icon:'none'});},
    closeContentRejected(){this.setData({contentRejectedOpen:false});},
    reselectRejectedImage(){this.setData({contentRejectedOpen:false});this.chooseImage();},
    manualFromRejected(){this.openManualEditor();},
    manualSyncLayers(){
      const layers=this._manualLayers||[],active=layers.find(h=>h.key===this._manualActiveKey)||null;
      this.setData({...presentation(active),manualActiveKey:active?active.key:'',manualLayerCount:layers.length,
        manualLayers:layers.map(h=>{const p=presentation(h);return {key:h.key,src:p.manualHatSrc,paintStyle:p.manualHatStyle,controlStyle:p.manualControlStyle};})});
    },
    manualRemember(before){
      this._manualHistory=this._manualHistory||[];
      const layers=(this._manualLayers||[]).map(h=>before&&h.key===this._manualActiveKey?{...before}:{...h});
      this._manualHistory.push({layers,activeKey:this._manualActiveKey});
      if(this._manualHistory.length>30)this._manualHistory.shift();
      this.setData({manualCanUndo:true});
    },
    manualSetHat(hat){
      this._manualLayers=this._manualLayers||[];
      const index=this._manualLayers.findIndex(h=>h.key===this._manualActiveKey);
      if(hat){
        const next={...Math2D.normalize(hat),key:index>=0?this._manualActiveKey:'hat-'+(++this._manualNextKey)};
        if(index>=0)this._manualLayers[index]=next;else this._manualLayers.push(next);
        this._manualActiveKey=next.key;
      }else{
        if(index>=0)this._manualLayers.splice(index,1);
        this._manualActiveKey=this._manualLayers.length?this._manualLayers[this._manualLayers.length-1].key:'';
      }
      this.manualSyncLayers();
    },
    selectManualLayer(e){
      const key=e.currentTarget.dataset.layerKey;
      if(!this.data.manualExporting&&(this._manualLayers||[]).some(h=>h.key===key)){
        this._manualActiveKey=key;this.manualSyncLayers();
      }
    },
    addManualHat(){
      if(this.data.manualExporting)return;
      if((this._manualLayers||[]).length>=20){wx.showToast({title:'最多可添加20顶帽子',icon:'none'});return;}
      this.manualRemember();
      const n=this._manualLayers.length,id=this.data.manualHat?this.data.manualHat.id:HATS[0].id;
      this._manualActiveKey='';
      this.manualSetHat({...defaultHat(id),x:0.35+n%3*0.15,y:0.25+Math.floor(n/3)%3*0.15,width:0.32});
    },
    async applyManualAvatarDefault(){
      // 默认帽子仅按这张图片的指纹匹配，不识别人或账号；用户开始编辑后不覆盖选择。
      const source=this.data.manualSource,first=this.data.manualHat,revision=this._manualHistory.length;
      try{
        if(!wx.createOffscreenCanvas)return;
        const node=wx.createOffscreenCanvas({type:'2d',width:17,height:16});
        const image=await loadCanvasImage(node,source),defaults=require('./avatar-defaults');
        const width=image.width||image.native&&image.native.width,height=image.height||image.native&&image.native.height;
        if(!width||!height||Math.abs(width/height-1)>0.12)return;
        // 分级缩小，避免不同设备在一次大幅缩小时抽样失真。
        let layer=image;
        for(let side=256;side>=32;side/=2){const stage=wx.createOffscreenCanvas({type:'2d',width:side,height:side});stage.getContext('2d').drawImage(layer,0,0,side,side);layer=stage;}
        node.width=17;node.height=16;const ctx=node.getContext('2d');ctx.drawImage(layer,0,0,17,16);
        const match=defaults.matchesSecurityAvatar(ctx.getImageData(0,0,17,16).data);
        if(match&&this.data.manualSource===source&&this.data.manualOpen&&!this.data.manualExporting&&this._manualHistory.length===revision&&this._manualLayers.length===1&&this.data.manualHat===first)
          this.manualSetHat({...first,id:'collected-security'});
      }catch(_){/* 本地指纹读取失败时保留普通默认帽子。 */}
    },
    selectManualHat(e){
      if(this.data.manualExporting)return;
      const id=e.currentTarget.dataset.id;
      if(!HATS.some(h=>h.id===id))return;
      this.manualRemember(this.data.manualHat);
      this.manualSetHat({...this.data.manualHat||defaultHat(),id});
      this.setData({manualDrawerExpanded:false});
    },
    undoManual(){
      if(this.data.manualExporting||!this._manualHistory||!this._manualHistory.length)return;
      const previous=this._manualHistory.pop();this._manualLayers=previous.layers.map(h=>({...h}));this._manualActiveKey=previous.activeKey;this.manualSyncLayers();this.setData({manualCanUndo:!!this._manualHistory.length});
    },
    flipManual(){if(this.data.manualHat&&!this.data.manualExporting){this.manualRemember(this.data.manualHat);this.manualSetHat({...this.data.manualHat,flip:-this.data.manualHat.flip});}},
    deleteManual(){if(this.data.manualHat&&!this.data.manualExporting){this.manualRemember(this.data.manualHat);this.manualSetHat(null);}},
    openHatDrawer(){if(!this.data.manualExporting)this.setData({manualDrawerExpanded:true,manualPerspectiveOpen:false});},
    closeHatDrawer(){this.setData({manualDrawerExpanded:false});},
    filterManualHats(e){
      const category=e.currentTarget.dataset.category;
      if(!CATEGORIES.includes(category))return;
      this.setData({manualCategory:category,manualHats:HATS.filter(h=>category==='全部'||(category==='收藏'?h.collected:h.category===category))});
    },
    toggleManualPerspective(){if(!this.data.manualExporting)this.setData({manualPerspectiveOpen:!this.data.manualPerspectiveOpen});},
    beginManualSlider(){if(!this.data.manualExporting&&!this._manualSliderBefore)this._manualSliderBefore=this.data.manualHat?{...this.data.manualHat}:null;},
    changeManualSlider(e){
      if(!this.data.manualHat||this.data.manualExporting)return;
      const field=e.currentTarget.dataset.field;
      if(!['angle','squash','skew'].includes(field))return;
      if(!this._manualSliderBefore)this._manualSliderBefore={...this.data.manualHat};
      const value=Number(e.detail.value);if(!Number.isFinite(value))return;
      this.manualSetHat({...this.data.manualHat,[field]:field==='squash'?value/100:value});
    },
    endManualSlider(e){
      this.changeManualSlider(e);
      if(this._manualSliderBefore){this.manualRemember(this._manualSliderBefore);this._manualSliderBefore=null;}
    },
    resetManualPerspective(){
      if(!this.data.manualHat||this.data.manualExporting)return;
      this.manualRemember(this.data.manualHat);this.manualSetHat({...this.data.manualHat,angle:0,squash:1,skew:0,flip:1});
    },
    startManualGesture(e){
      if(this.data.manualExporting)return;
      if(e.currentTarget.dataset.layerKey)this.selectManualLayer(e);
      if(!this.data.manualHat)return;
      if(!this._manualRect){this.measureManualStage();return;}
      const touches=Array.from(e.touches||[]).map(point);if(!touches.length)return;
      const hat={...this.data.manualHat},r=this._manualRect;
      const center={x:r.left+hat.x*r.width,y:r.top+hat.y*r.height};
      this._manualGesture={before:hat,state:hat,touches,center,mode:e.currentTarget.dataset.mode||'move',changed:false};
    },
    moveManualGesture(e){
      const g=this._manualGesture,r=this._manualRect;if(!g||!r||this.data.manualExporting)return;
      const touches=Array.from(e.touches||[]).map(point);if(!touches.length)return;
      if(touches.length!==g.touches.length){g.state={...this.data.manualHat};g.touches=touches;return;}
      let next={...g.state};
      if(touches.length>=2){
        const before=midpoint(g.touches[0],g.touches[1]),now=midpoint(touches[0],touches[1]);
        next.x+=(now.x-before.x)/r.width;next.y+=(now.y-before.y)/r.height;
        next.width*=distance(touches[0],touches[1])/Math.max(1,distance(g.touches[0],g.touches[1]));
        next.angle+=angle(touches[0],touches[1])-angle(g.touches[0],g.touches[1]);
      }else if(g.mode==='scale')next.width*=distance(touches[0],g.center)/Math.max(1,distance(g.touches[0],g.center));
      else if(g.mode==='rotate')next.angle+=angle(g.center,touches[0])-angle(g.center,g.touches[0]);
      else{next.x+=(touches[0].x-g.touches[0].x)/r.width;next.y+=(touches[0].y-g.touches[0].y)/r.height;}
      g.changed=true;this.manualSetHat(next);
    },
    endManualGesture(){
      const g=this._manualGesture;this._manualGesture=null;
      if(g&&g.changed)this.manualRemember(g.before);
    },
    async finishManual(){
      if(this.data.manualExporting||!this.data.manualHat){if(!this.data.manualHat)wx.showToast({title:'请先选择一顶帽子',icon:'none'});return;}
      const layers=this._manualLayers.map(h=>({...h})),source=this.data.manualSource;
      this.setData({manualExporting:true});wx.showLoading({title:'合成图片中…',mask:true});
      try{
        const info=await new Promise((resolve,reject)=>wx.getImageInfo({src:source,success:resolve,fail:reject}));
        const node=await new Promise((resolve,reject)=>this.createSelectorQuery().select('#manual-export').fields({node:true,size:true}).exec(res=>res[0]&&res[0].node?resolve(res[0].node):reject(new Error('Canvas unavailable'))));
        const factor=Math.min(1,4096/Math.max(info.width,info.height));
        const width=Math.max(1,Math.round(info.width*factor)),height=Math.max(1,Math.round(info.height*factor));
        node.width=width;node.height=height;
        const context=node.getContext('2d');context.clearRect(0,0,width,height);
        const original=await loadCanvasImage(node,info.path||source);
        context.drawImage(original,0,0,width,height);
        const loaded=new Map();
        for(const hat of layers){
          const asset=assetFor(hat);if(!loaded.has(asset.id))loaded.set(asset.id,await loadCanvasImage(node,asset.src));
          const overlay=loaded.get(asset.id),p=Math2D.exportPlacement(hat,asset,width,height,1000,1000);
          context.save();context.translate(p.x,p.y);context.transform(p.a,p.b,p.c,p.d,0,0);
          context.drawImage(overlay,-p.width/2,-p.height/2,p.width,p.height);context.restore();
        }
        const temp=await new Promise((resolve,reject)=>wx.canvasToTempFilePath({canvas:node,fileType:'png',x:0,y:0,width,height,destWidth:width,destHeight:height,success:resolve,fail:reject},this));
        this.setData({resultImage:temp.tempFilePath,manualOpen:false,manualDrawerExpanded:false,resultPreviewOpen:true});
      }catch(err){console.error('手动合成失败',{message:String(err.errMsg||err.message||'export failed')});wx.showToast({title:'图片合成失败，请重试',icon:'none'});}
      finally{wx.hideLoading();this.setData({manualExporting:false});}
    }
  }
};
