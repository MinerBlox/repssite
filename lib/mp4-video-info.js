function* boxes(view, start, end) {
  for (let offset = start; offset + 8 <= end;) {
    const length = view.getUint32(offset);
    const wide = length === 1;
    if (wide && offset + 16 > end) break;
    const header = wide ? 16 : 8;
    const size = wide ? Number(view.getBigUint64(offset + 8)) : length || end - offset;
    if (!Number.isSafeInteger(size) || size < header || !Number.isSafeInteger(offset + size)) break;
    yield { type: tag(view, offset + 4), start: offset, data: offset + header, end: Math.min(end, offset + size), size };
    offset += size;
  }
}

function tag(view, offset) {
  return String.fromCharCode(view.getUint8(offset), view.getUint8(offset + 1), view.getUint8(offset + 2), view.getUint8(offset + 3));
}

function child(view, parent, type, offset = 0) {
  if (!parent) return;
  for (const box of boxes(view, parent.data + offset, parent.end)) if (box.type === type) return box;
}

function duration(view, header) {
  if (!header || header.end <= header.data) return 0;
  const wide = view.getUint8(header.data) === 1;
  const start = header.data + (wide ? 20 : 12);
  if (start + (wide ? 12 : 8) > header.end) return 0;
  const scale = view.getUint32(start);
  const ticks = wide ? Number(view.getBigUint64(start + 4)) : view.getUint32(start + 4);
  if (!scale || !Number.isSafeInteger(ticks) || (!wide && ticks === 0xffffffff)) return 0;
  return ticks / scale;
}

function sampleBitrate(view, table, seconds) {
  const sizes = child(view, table, "stsz");
  if (!seconds || !sizes || sizes.data + 12 > sizes.end) return 0;
  const fixed = view.getUint32(sizes.data + 4);
  const count = view.getUint32(sizes.data + 8);
  if (fixed) return Math.round(fixed * count * 8 / seconds);
  const first = sizes.data + 12;
  if (count > (sizes.end - first) / 4) return 0;
  let total = 0;
  for (let sample = 0; sample < count; sample++) total += view.getUint32(first + sample * 4);
  return Math.round(total * 8 / seconds);
}

const codecs = { avc1: "H.264", avc3: "H.264", hvc1: "HEVC", hev1: "HEVC", av01: "AV1", vp09: "VP9" };

export function mp4VideoInfo(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const top = [...boxes(view, 0, view.byteLength)];
  const moov = top.find(box => box.type === "moov");
  const last = top.at(-1);
  const nextOffset = !moov && last && last.start + last.size >= view.byteLength ? last.start + last.size : undefined;
  const movieOffset = moov && moov.end - moov.start < moov.size ? moov.start : undefined;
  const result = { hasFileType: top.some(box => box.type === "ftyp"), movieOffset, nextOffset };
  if (!moov) return result;
  for (const track of boxes(view, moov.data, moov.end)) {
    if (track.type !== "trak") continue;
    const media = child(view, track, "mdia");
    const handler = child(view, media, "hdlr");
    if (!handler || handler.data + 12 > handler.end || tag(view, handler.data + 8) !== "vide") continue;
    const table = child(view, child(view, media, "minf"), "stbl");
    const descriptions = child(view, table, "stsd");
    if (!descriptions) continue;
    for (const sample of boxes(view, descriptions.data + 8, descriptions.end)) {
      if (sample.data + 28 > sample.end) continue;
      let width = view.getUint16(sample.data + 24);
      let height = view.getUint16(sample.data + 26);
      if (!width || !height) continue;
      const trackHeader = child(view, track, "tkhd");
      if (trackHeader && trackHeader.end > trackHeader.data) {
        const matrix = trackHeader.data + (view.getUint8(trackHeader.data) === 1 ? 52 : 40);
        if (matrix + 20 <= trackHeader.end && Math.abs(view.getInt32(matrix + 4)) > Math.abs(view.getInt32(matrix))) {
          [width, height] = [height, width];
        }
      }
      const seconds = duration(view, child(view, media, "mdhd")) || duration(view, child(view, moov, "mvhd"));
      const measured = sampleBitrate(view, table, seconds);
      const bitrate = child(view, sample, "btrt", 78);
      const signalled = bitrate && bitrate.data + 12 <= bitrate.end ? view.getUint32(bitrate.data + 8) : 0;
      return { ...result, width, height, codec: codecs[sample.type] || sample.type, duration: seconds,
        videoBitrate: measured || signalled, videoBitrateSource: measured ? "video samples" : signalled ? "video track metadata" : "" };
    }
  }
  return result;
}
