// Usage: node scripts/upscale-icon.js in.png out.png size  (bilinear PNG upscale, 8-bit RGB/RGBA)
const fs=require('fs'),zlib=require('zlib');
const [src,dst,N]=[process.argv[2],process.argv[3],+process.argv[4]];
const b=fs.readFileSync(src);let p=8,ihdr,idat=[];
while(p<b.length){const len=b.readUInt32BE(p),t=b.toString('ascii',p+4,p+8),d=b.subarray(p+8,p+8+len);if(t==='IHDR')ihdr=d;if(t==='IDAT')idat.push(d);p+=12+len;}
const W=ihdr.readUInt32BE(0),H=ihdr.readUInt32BE(4),bd=ihdr[8],ct=ihdr[9],il=ihdr[12];
if(bd!==8||il)throw Error('unsupported '+bd+' '+il);const bpp={6:4,2:3}[ct];if(!bpp)throw Error('ct '+ct);
const raw=zlib.inflateSync(Buffer.concat(idat)),st=W*bpp,px=Buffer.alloc(W*H*4);let prev=Buffer.alloc(st);
for(let y=0;y<H;y++){const f=raw[y*(st+1)],r=Buffer.from(raw.subarray(y*(st+1)+1,(y+1)*(st+1)));
for(let x=0;x<st;x++){const a=x>=bpp?r[x-bpp]:0,u=prev[x],c=x>=bpp?prev[x-bpp]:0;let v=0;
if(f===1)v=a;else if(f===2)v=u;else if(f===3)v=(a+u)>>1;else if(f===4){const q=a+u-c,pa=Math.abs(q-a),pb=Math.abs(q-u),pc=Math.abs(q-c);v=pa<=pb&&pa<=pc?a:pb<=pc?u:c;}r[x]=(r[x]+v)&255;}
for(let x=0;x<W;x++){for(let k=0;k<bpp;k++)px[(y*W+x)*4+k]=r[x*bpp+k];if(bpp===3)px[(y*W+x)*4+3]=255;}prev=r;}
const out=Buffer.alloc(N*(N*4+1));
for(let y=0;y<N;y++){out[y*(N*4+1)]=0;const fy=Math.max(0,(y+.5)*H/N-.5),y0=Math.floor(fy),y1=Math.min(H-1,y0+1),wy=fy-y0;
for(let x=0;x<N;x++){const fx=Math.max(0,(x+.5)*W/N-.5),x0=Math.floor(fx),x1=Math.min(W-1,x0+1),wx=fx-x0;
for(let k=0;k<4;k++){const g=(xx,yy)=>px[(yy*W+xx)*4+k];out[y*(N*4+1)+1+x*4+k]=Math.round(g(x0,y0)*(1-wx)*(1-wy)+g(x1,y0)*wx*(1-wy)+g(x0,y1)*(1-wx)*wy+g(x1,y1)*wx*wy);}}}
const crcT=[...Array(256)].map((_,n)=>{let c=n;for(let k=0;k<8;k++)c=c&1?0xedb88320^(c>>>1):c>>>1;return c>>>0;});
const crc=buf=>{let c=~0;for(const v of buf)c=crcT[(c^v)&255]^(c>>>8);return(~c)>>>0;};
const chunk=(t,d)=>{const l=Buffer.alloc(4);l.writeUInt32BE(d.length);const td=Buffer.concat([Buffer.from(t),d]);const c=Buffer.alloc(4);c.writeUInt32BE(crc(td));return Buffer.concat([l,td,c]);};
const h=Buffer.alloc(13);h.writeUInt32BE(N,0);h.writeUInt32BE(N,4);h[8]=8;h[9]=6;
fs.writeFileSync(dst,Buffer.concat([b.subarray(0,8),chunk('IHDR',h),chunk('IDAT',zlib.deflateSync(out)),chunk('IEND',Buffer.alloc(0))]));
