const clamp=(n,min,max)=>Math.max(min,Math.min(max,n));
function matrix(hat){
  const r=hat.angle*Math.PI/180,k=Math.tan(hat.skew*Math.PI/180),c=Math.cos(r),s=Math.sin(r);
  return {a:c*hat.flip,b:s*hat.flip,c:(c*k-s)*hat.squash,d:(s*k+c)*hat.squash};
}
function fitImage(w,h,stageW,stageH){
  const scale=Math.min(stageW/w,stageH/h);
  return {x:(stageW-w*scale)/2,y:(stageH-h*scale)/2,width:w*scale,height:h*scale,scale};
}
function exportPlacement(hat,asset,w,h,stageW,stageH){
  const fit=fitImage(w,h,stageW,stageH);
  const width=hat.width*stageW/fit.scale;
  return {x:(hat.x*stageW-fit.x)/fit.scale,y:(hat.y*stageH-fit.y)/fit.scale,width,height:width*asset.height/asset.width,...matrix(hat)};
}
function normalize(hat){
  return {...hat,x:clamp(hat.x,-0.25,1.25),y:clamp(hat.y,-0.25,1.25),width:clamp(hat.width,0.06,1.8),
    angle:((hat.angle+180)%360+360)%360-180,squash:clamp(hat.squash,0.35,1.35),skew:clamp(hat.skew,-40,40),flip:hat.flip<0?-1:1};
}
module.exports={clamp,matrix,fitImage,exportPlacement,normalize};
