import fs from 'node:fs';
const dir='C:\\ZATCA-Tests\\SDK-Analysis\\app_signed';
function extractQr(xml){
  const m=xml.match(/<cac:AdditionalDocumentReference>[\s\S]*?<cbc:ID>QR<\/cbc:ID>[\s\S]*?<cbc:EmbeddedDocumentBinaryObject[^>]*>([\s\S]*?)<\/cbc:EmbeddedDocumentBinaryObject>/);
  return m?m[1].trim():null;
}
function decodeQr(b64){
  const buf=Buffer.from(b64,'base64');
  // TLV: tag(1) + len(1) + value
  const tags={};let i=0;
  while(i<buf.length){
    const tag=buf[i];const len=buf[i+1];const val=buf.subarray(i+2,i+2+len).toString('utf8');
    tags[tag]=val;i+=2+len;
  }
  return tags;
}
for(const f of fs.readdirSync(dir).filter(x=>x.endsWith('_signed.xml'))){
  const xml=fs.readFileSync(dir+'\\'+f,'utf8');
  const qr=extractQr(xml);
  const tags=decodeQr(qr);
  console.log(f, 'tags:', Object.keys(tags).join(','), '| seller:', tags[1], '| vat:', tags[2], '| total:', tags[4], '| vatAmt:', tags[5]);
}