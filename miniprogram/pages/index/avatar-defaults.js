// 仅识别指定小新图片的内容指纹；不匹配微信账号或人物身份。
const REFERENCE={"bits":"1022220111000121102222111200002110222112222200011011111222222001101001122222220010020111222222001210011122222200101011112222220010212111122220021022102111110001102121002221010210011102201020201120110110101010211001000110001022102212221010002210102010012022","colors":[183,190,171,147,160,159,41,45,45,120,131,131,175,168,135,153,131,116,1,1,1,24,26,26,169,198,104,153,173,90,107,121,78,118,135,82,173,195,125,169,170,108,191,138,138,157,179,104]};
function fingerprint(data){
  const gray=(x,y)=>{const i=(y*17+x)*4;return data[i]*0.299+data[i+1]*0.587+data[i+2]*0.114;};
  const bits=[];for(let y=0;y<16;y++)for(let x=0;x<16;x++){const d=gray(x,y)-gray(x+1,y);bits.push(d>4?1:d<-4?0:2);};
  const colors=[];for(let gy=0;gy<4;gy++)for(let gx=0;gx<4;gx++){
    const sums=[0,0,0];let count=0;
    for(let y=gy*4;y<(gy+1)*4;y++)for(let x=gx*4;x<(gx+1)*4;x++){const i=(y*17+x)*4;for(let c=0;c<3;c++)sums[c]+=data[i+c];count++;}
    colors.push(...sums.map(n=>Math.round(n/count)));
  }
  return {bits:bits.join(''),colors};
}
function matchesSecurityAvatar(data){
  if(!data||data.length!==17*16*4)return false;
  const actual=fingerprint(data);let mismatches=0,compared=0,error=0;
  for(let i=0;i<256;i++)if(actual.bits[i]!=='2'&&REFERENCE.bits[i]!=='2'){compared++;if(actual.bits[i]!==REFERENCE.bits[i])mismatches++;}
  for(let i=0;i<48;i++)error+=(actual.colors[i]-REFERENCE.colors[i])**2;
  return compared>=40&&mismatches/compared<=0.13&&Math.sqrt(error/48)/255<=0.05;
}
module.exports={fingerprint,matchesSecurityAvatar};
