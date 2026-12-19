import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';
import { districts, shifts } from '@ph/contracts';

export interface CardContent {
  cardId: string;
  version: number;
  candidateId: string;
  name: string;
  centreId: string;
  centreName: string;
  district: string;
  /** Not carried by SeatAssigned today; printed when known. */
  centreAddress?: string | null;
  shiftId: string;
  room: string;
  seatNo: number;
  groundFloor: boolean;
  scribe: boolean;
  reportingTime: string;
  /** PNG or JPEG bytes are embedded; anything else (SVG) gets a labelled box. */
  photo: Buffer | null;
  photoVersion: number;
  verifyUrl: string;
  issuedAt: string;
}

const INK = '#1A1A17';
const GREEN = '#0E4D32';
const MUTED = '#5A574E';
const RULE = '#B9B3A3';

const districtName = new Map(districts.map((d) => [d.code, d.name]));
const isPng = (b: Buffer) => b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
const isJpeg = (b: Buffer) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;

/** "2026-12-12" → "Saturday, 12 December 2026" (fixed calendar date, no clock involved). */
function longDate(ymd: string): string {
  const d = new Date(`${ymd}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return ymd;
  return d.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
}

/**
 * Renders one admit card as an A4 PDF: a plain register-style document (ruled sections, square
 * corners, serif headings) with the candidate's photo and a QR that the public check page reads.
 */
export async function renderCardPdf(c: CardContent): Promise<Buffer> {
  // The QR is drawn as vector squares from the qrcode matrix: sharp at any print size and about
  // 6 ms cheaper per card than encoding and embedding a PNG.
  const qr = QRCode.create(c.verifyUrl, { errorCorrectionLevel: 'M' }).modules;
  const doc = new PDFDocument({
    size: 'A4',
    margin: 0,
    info: { Title: `Admit card ${c.candidateId} v${c.version}`, Author: 'ParikshaHub', CreationDate: new Date(c.issuedAt) },
  });
  const chunks: Buffer[] = [];
  doc.on('data', (b: Buffer) => chunks.push(b));
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });

  const L = 48;
  const R = 595.28 - 48;
  const W = R - L;
  const shift = shifts[c.shiftId];

  // Masthead
  doc.rect(L, 40, W, 3).fill(INK);
  doc.fillColor(MUTED).font('Helvetica-Bold').fontSize(7.5).text('STATE COMBINED RECRUITMENT EXAMINATION 2026', L, 54, { characterSpacing: 1.2 });
  doc.fillColor(INK).font('Times-Roman').fontSize(28).text('Admit Card', L, 66);
  doc.fillColor(MUTED).font('Helvetica').fontSize(9).text('Issued by the Recruitment Board through ParikshaHub. Bring this card and a photo ID.', L, 100);

  // Version stamp (square, outlined, like a rubber stamp)
  const sw = 118;
  doc.lineWidth(1.6).strokeColor(GREEN).rect(R - sw, 56, sw, 46).stroke();
  doc.fillColor(GREEN).font('Helvetica-Bold').fontSize(7).text('CARD VERSION', R - sw, 63, { width: sw, align: 'center', characterSpacing: 1 });
  doc.font('Courier-Bold').fontSize(20).text(`v${c.version}`, R - sw, 74, { width: sw, align: 'center' });
  doc.rect(L, 120, W, 0.8).fill(INK);

  // Right column: photo and QR
  const colX = R - 132;
  const photoY = 138;
  doc.lineWidth(0.8).strokeColor(INK).rect(colX, photoY, 132, 160).stroke();
  if (c.photo && (isPng(c.photo) || isJpeg(c.photo))) {
    doc.image(c.photo, colX + 4, photoY + 4, { fit: [124, 152], align: 'center', valign: 'center' });
  } else {
    doc.save().lineWidth(0.6).dash(3, { space: 3 }).strokeColor(RULE).rect(colX + 8, photoY + 8, 116, 144).stroke().undash().restore();
    doc.fillColor(MUTED).font('Helvetica-Bold').fontSize(8).text('PHOTOGRAPH', colX, photoY + 62, { width: 132, align: 'center', characterSpacing: 1 });
    doc.font('Helvetica').fontSize(7.5).text(`on record, version ${c.photoVersion}`, colX + 8, photoY + 76, { width: 116, align: 'center' });
    doc.text('(checked at the gate)', colX + 8, photoY + 88, { width: 116, align: 'center' });
  }
  const qrY = photoY + 176;
  const quiet = 2;
  const cell = 120 / (qr.size + quiet * 2);
  for (let r = 0; r < qr.size; r++) {
    for (let col = 0; col < qr.size; col++) {
      if (qr.get(r, col)) doc.rect(colX + 6 + (col + quiet) * cell, qrY + (r + quiet) * cell, cell + 0.02, cell + 0.02);
    }
  }
  doc.fill(INK);
  doc.fillColor(INK).font('Helvetica-Bold').fontSize(7.5).text('SCAN TO VERIFY', colX, qrY + 124, { width: 132, align: 'center', characterSpacing: 1 });
  doc.fillColor(MUTED).font('Courier-Bold').fontSize(6).text(c.cardId, colX, qrY + 136, { width: 132, align: 'center' });

  // Left column: ruled sections of label / value rows
  const lw = colX - 20 - L;
  let y = 138;
  const section = (title: string) => {
    doc.fillColor(GREEN).font('Helvetica-Bold').fontSize(7.5).text(title.toUpperCase(), L, y, { characterSpacing: 1.2 });
    y += 12;
    doc.rect(L, y, lw, 0.6).fill(INK);
    y += 6;
  };
  const row = (label: string, value: string, mono = false) => {
    doc.fillColor(MUTED).font('Helvetica').fontSize(8.5).text(label, L, y + 1, { width: 108 });
    doc.fillColor(INK).font(mono ? 'Courier-Bold' : 'Times-Roman').fontSize(mono ? 10.5 : 11.5);
    const h = doc.heightOfString(value, { width: lw - 112 });
    doc.text(value, L + 112, y, { width: lw - 112 });
    y += Math.max(15, h + 3);
    doc.rect(L, y - 1, lw, 0.3).fill(RULE);
    y += 4;
  };

  section('Candidate');
  row('Name', c.name);
  row('Application no.', c.candidateId, true);
  y += 8;
  section('Examination');
  row('Shift', c.shiftId, true);
  row('Date', shift ? longDate(shift.date) : '—');
  row('Time', shift ? `${shift.start} to ${shift.end}` : '—');
  row('Report by', c.reportingTime ? `${c.reportingTime.split(' ')[1] ?? c.reportingTime} (gate closes at start)` : '—');
  y += 8;
  section('Centre');
  row('Centre', c.centreName);
  row('Centre code', c.centreId, true);
  row('District', `${districtName.get(c.district) ?? c.district} (${c.district})`);
  if (c.centreAddress) row('Address', c.centreAddress);
  y += 8;
  section('Seat');
  row('Room', c.room);
  row('Seat no.', String(c.seatNo), true);
  const facilities = [c.groundFloor ? 'Ground floor seat' : null, c.scribe ? 'Scribe permitted' : null].filter(Boolean).join(', ');
  row('Facilities', facilities || 'None requested');

  // Instructions
  y = Math.max(y + 14, qrY + 160);
  section('Instructions');
  const notes = [
    'Report at the centre by the time above. Entry closes when the examination starts.',
    'Carry this card (printed) and an original government photo ID. The photo on this card must match you.',
    'Only the latest version of this card is valid. The QR check shows VALID, REPLACED or WITHDRAWN.',
    'Do not bring phones, calculators or written material into the examination hall.',
    'Mark answers on the OMR sheet with a black ball-point pen only.',
  ];
  doc.fillColor(INK).font('Times-Roman').fontSize(10);
  notes.forEach((n, i) => {
    doc.text(`${i + 1}.  ${n}`, L, y, { width: W });
    y = doc.y + 3;
  });

  // Signatures, signed in the hall
  y += 22;
  const bw = (W - 24) / 2;
  for (const [i, label] of ["Candidate's signature (sign in the hall)", "Invigilator's signature and date"].entries()) {
    const x = L + i * (bw + 24);
    doc.lineWidth(0.8).strokeColor(INK).rect(x, y, bw, 58).stroke();
    doc.fillColor(MUTED).font('Helvetica').fontSize(7.5).text(label, x + 8, y + 64, { width: bw - 8, lineBreak: false });
  }

  // Footer
  const fy = 841.89 - 64;
  doc.rect(L, fy, W, 0.8).fill(INK);
  doc.fillColor(MUTED).font('Courier-Bold').fontSize(7);
  doc.text(`card ${c.cardId}  ·  ${c.candidateId}/v${c.version}.pdf  ·  photo v${c.photoVersion}`, L, fy + 8, { width: W, lineBreak: false });
  doc.text(`issued ${c.issuedAt}`, L, fy + 18, { width: W, lineBreak: false });
  doc.font('Helvetica').fontSize(7).text('Any earlier version of this card is withdrawn. Verify at the address in the QR code.', L, fy + 28, { width: W, lineBreak: false });

  doc.end();
  return done;
}
