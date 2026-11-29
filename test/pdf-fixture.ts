import {createHash} from 'node:crypto';

// A real, small PDF written in TypeScript, including page labels, a named
// destination, nested outline, Unicode mapping, and deliberately unordered text.
export function pdfFixture(options: {outline?: boolean; empty?: boolean; password?: boolean} = {}): Uint8Array {
  const objects: string[] = [];
  const add = (value: string) => {objects.push(value); return objects.length;};
  const text = (value: string, x: number, y: number, size = 12) => `BT /F1 ${size} Tf 1 0 0 1 ${x} ${y} Tm <${Buffer.from(value, 'latin1').toString('hex')}> Tj ET\n`;
  const streams = options.empty ? ['', '', ''] : [
    text('The PDF Reading Room', 72, 730, 20) + text('Caf\xe9 \x80 \x81 \x82', 72, 690) + text('A traveller reads beside the station lamp.', 72, 660) + text('The quiet room gives the traveller time to think.', 72, 642),
    '',
    text('Workshop', 72, 730, 20) +
    [0, 1, 2].map(i => text(`Right column ${i + 1}.`, 330, 690 - i * 18)).join('') +
    [0, 1, 2].map(i => text(`Left column ${i + 1}.`, 72, 690 - i * 18)).join('') +
    text('Practical exercise', 72, 580, 16) + text('Needle passage for a saved note.', 72, 550),
  ];
  add(''); add('');
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding /ToUnicode 11 0 R >>');
  add('<< /Title (The PDF Reading Room) /Author (Demo Author) >>');
  streams.forEach((stream, i) => {
    add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> /XObject << /Im1 12 0 R >> >> /Contents ${6 + i * 2} 0 R >>`);
    const content = stream || (options.empty ? 'q 20 0 0 20 72 700 cm /Im1 Do Q' : '');
    add(`<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`);
  });
  const cmap = '/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def /CMapName /Demo def /CMapType 2 def 1 begincodespacerange <00> <FF> endcodespacerange 1 beginbfrange <00> <7F> <0000> endbfrange 4 beginbfchar <80> <4E2D6587> <81> <00650301> <82> <D83DDC69D83CDFFD200DD83DDCBB> <E9> <00E9> endbfchar endcmap CMapName currentdict /CMap defineresource pop end end';
  add(`<< /Length ${cmap.length} >>\nstream\n${cmap}\nendstream`);
  add('<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /ASCIIHexDecode /Length 3 >>\nstream\n00>\nendstream');
  objects[0] = '<< /Type /Catalog /Pages 2 0 R /PageLabels << /Nums [0 << /S /r >> 2 << /S /D /St 1 >>] >>';
  if (options.outline !== false) {
    objects[0] += ' /Outlines 13 0 R /Names << /Dests << /Names [(workshop) [9 0 R /Fit]] >> >>';
    add('<< /Type /Outlines /First 14 0 R /Last 15 0 R /Count 3 >>');
    add('<< /Title (Introduction) /Parent 13 0 R /Dest [5 0 R /Fit] /Next 15 0 R >>');
    add('<< /Title (Workshop) /Parent 13 0 R /Dest (workshop) /Prev 14 0 R /First 16 0 R /Last 16 0 R /Count 1 >>');
    add('<< /Title (Practical exercise) /Parent 15 0 R /Dest [9 0 R /XYZ null 580 null] >>');
  }
  objects[0] += ' >>';
  objects[1] = '<< /Type /Pages /Kids [5 0 R 7 0 R 9 0 R] /Count 3 >>';
  let encryption = '';
  if (options.password) {
    const padding = Buffer.from('28bf4e5e4e758a4164004e56fffa01082e2e00b6d0683e802f0ca9fe6453697a', 'hex');
    const md5 = (value: Buffer) => createHash('md5').update(value).digest();
    const pad = (password: string) => Buffer.concat([Buffer.from(password), padding]).subarray(0, 32);
    const rc4 = (key: Buffer, value: Buffer) => {
      const s = Array.from({length: 256}, (_, i) => i); let j = 0;
      for (let i = 0; i < 256; i++) {j = (j + s[i]! + key[i % key.length]!) % 256; [s[i], s[j]] = [s[j]!, s[i]!];}
      let i = 0; j = 0;
      return Buffer.from(value.map(byte => {i = (i + 1) % 256; j = (j + s[i]!) % 256; [s[i], s[j]] = [s[j]!, s[i]!]; return byte ^ s[(s[i]! + s[j]!) % 256]!;}));
    };
    const owner = rc4(md5(pad('owner')).subarray(0, 5), pad('secret'));
    const id = Buffer.alloc(16, 1), permissions = Buffer.alloc(4); permissions.writeInt32LE(-4);
    const key = md5(Buffer.concat([pad('secret'), owner, permissions, id])).subarray(0, 5);
    const user = rc4(key, padding);
    const number = add(`<< /Filter /Standard /V 1 /R 2 /Length 40 /O <${owner.toString('hex')}> /U <${user.toString('hex')}> /P -4 >>`);
    encryption = ` /Encrypt ${number} 0 R /ID [<${id.toString('hex')}> <${id.toString('hex')}>]`;
  }
  let output = '%PDF-1.7\n', offsets = [0];
  objects.forEach((object, i) => {offsets.push(Buffer.byteLength(output)); output += `${i + 1} 0 obj\n${object}\nendobj\n`;});
  const xref = Buffer.byteLength(output);
  output += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` + offsets.slice(1).map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  output += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info 4 0 R${encryption} >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(output);
}
