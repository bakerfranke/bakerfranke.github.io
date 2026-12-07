// Reads the Genius lyrics dataset (song_lyrics.zip) right in the browser.
//
// This is the web version's stand-in for artist_report.py. It runs as a Web
// Worker, so the page stays responsive during the minute or two it takes.
// The zip is never uploaded anywhere and never loaded into memory all at
// once: the browser reads it from disk a piece at a time, unzips each piece
// (DecompressionStream) and looks at the CSV rows as they go by, keeping
// only the songs by the artist we're looking for.
//
// Messages in:   {type: "open", file}             a song_lyrics.zip the visitor picked
//                {type: "find", artist}           pull out one artist's songs
// Messages out:  {type: "progress", percent}
//                {type: "found", artist, csv, songs}
//                {type: "not_found", suggestions}
//                {type: "error", message}

let zipFile = null;
let index = null;  // artist name -> song count, filled in by the first full pass

self.onmessage = async (event) => {
  const message = event.data;
  try {
    if (message.type === "open") {
      zipFile = message.file;
      index = null;
      await findCsvEntry(zipFile);  // fail now if it isn't the right kind of file
      self.postMessage({ type: "opened" });
    } else if (message.type === "find") {
      self.postMessage(await findArtist(message.artist));
    }
  } catch (error) {
    self.postMessage({ type: "error", message: error.message || String(error) });
  }
};

// ---------- Finding an artist ----------

function simplify(name) {
  // Same as simplify() in artist_lookup.py: "Beyoncé" and "beyonce" compare equal.
  return name.trim().toLowerCase().normalize("NFKD").replace(/\p{M}/gu, "");
}

async function findArtist(name) {
  const target = simplify(name);
  let wanted;  // the dataset's exact spellings that match, if we know them yet
  if (index) {
    wanted = new Set([...index.keys()].filter((artist) => simplify(artist) === target));
    if (!wanted.size) return { type: "not_found", suggestions: suggest(target) };
  }

  const counts = index ? null : new Map();  // first pass: count every artist on the way
  const matches = new Map();                // exact spelling -> its songs
  const isWanted = new Map();               // artist -> true/false, worked out once per name

  await readRows(zipFile, (row) => {
    const artist = row.artist();
    if (counts) {
      const seen = counts.get(artist);
      counts.set(artist, (seen || 0) + 1);
      if (seen === undefined) isWanted.set(artist, simplify(artist) === target);
    }
    if (wanted ? wanted.has(artist) : isWanted.get(artist)) {
      if (!matches.has(artist)) matches.set(artist, []);
      matches.get(artist).push(row.song());
    }
  });
  if (counts) index = counts;

  if (!matches.size) return { type: "not_found", suggestions: suggest(target) };
  // An artist can be listed under two spellings ("ABBA", "Abba"). Use the bigger one.
  const [artist, songs] = [...matches].sort((a, b) => b[1].length - a[1].length)[0];
  return { type: "found", artist, songs: songs.length, csv: toCsv(songs) };
}

function suggest(target) {
  // Like lookup() in artist_lookup.py: names containing what was typed, plus
  // close spellings (typos), biggest catalogs first.
  const found = [];
  for (const [artist, count] of index) {
    const simple = simplify(artist);
    if (simple.includes(target) || closeSpelling(simple, target)) found.push([artist, count]);
  }
  return found.sort((a, b) => b[1] - a[1]).slice(0, 8).map(([artist]) => artist);
}

function closeSpelling(a, b) {
  // At most 2 letters added, removed or changed (and not for very short names).
  if (b.length < 4 || Math.abs(a.length - b.length) > 2) return false;
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(previous[j] + 1, row[j - 1] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      best = Math.min(best, row[j]);
    }
    if (best > 2) return false;
    previous = row;
  }
  return previous[b.length] <= 2;
}

function toCsv(songs) {
  // The same columns as the local version's artist files.
  const cell = (value) => /[",\n\r]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
  const lines = ["id,title,year,lyrics"];
  for (const song of songs) lines.push([song.id, song.title, song.year, song.lyrics].map(cell).join(","));
  return lines.join("\n") + "\n";
}

// ---------- Reading the zip ----------
// A zip file ends with a directory listing each file inside it: where its
// compressed bytes start and how long they are. Files over 4 GB (this CSV is
// 9 GB) keep those numbers in a "Zip64" extra field.

async function bytes(file, start, end) {
  return new DataView(await file.slice(start, end).arrayBuffer());
}

function u64(view, at) {
  return view.getUint32(at, true) + view.getUint32(at + 4, true) * 2 ** 32;
}

async function findCsvEntry(file) {
  const tailStart = Math.max(0, file.size - 65_557);
  const tail = await bytes(file, tailStart, file.size);
  let end = -1;
  for (let i = tail.byteLength - 22; i >= 0; i--) {
    if (tail.getUint32(i, true) === 0x06054b50) { end = i; break; }
  }
  if (end < 0) throw new Error("That doesn't look like a zip file.");

  let directory = tail.getUint32(end + 16, true);
  let directorySize = tail.getUint32(end + 12, true);
  if (directory === 0xffffffff && end >= 20 && tail.getUint32(end - 20, true) === 0x07064b50) {
    const zip64 = await bytes(file, u64(tail, end - 12), u64(tail, end - 12) + 56);
    directorySize = u64(zip64, 40);
    directory = u64(zip64, 48);
  }

  const list = await bytes(file, directory, directory + directorySize);
  for (let at = 0; at + 46 <= list.byteLength && list.getUint32(at, true) === 0x02014b50;) {
    const nameLength = list.getUint16(at + 28, true);
    const extraLength = list.getUint16(at + 30, true);
    const commentLength = list.getUint16(at + 32, true);
    const name = new TextDecoder().decode(new Uint8Array(list.buffer, at + 46, nameLength));
    const entry = {
      name,
      method: list.getUint16(at + 10, true),
      compressedSize: list.getUint32(at + 20, true),
      size: list.getUint32(at + 24, true),
      offset: list.getUint32(at + 42, true),
    };
    // Zip64 extra field: the big numbers, in this order, for whichever ones didn't fit.
    for (let x = at + 46 + nameLength; x + 4 <= at + 46 + nameLength + extraLength;) {
      const id = list.getUint16(x, true);
      const length = list.getUint16(x + 2, true);
      if (id === 0x0001) {
        let field = x + 4;
        for (const key of ["size", "compressedSize", "offset"]) {
          if (entry[key] === 0xffffffff) { entry[key] = u64(list, field); field += 8; }
        }
      }
      x += 4 + length;
    }
    if (name.toLowerCase().endsWith(".csv")) {
      if (entry.method !== 8 && entry.method !== 0) throw new Error("This zip uses a kind of compression the browser can't read.");
      const local = await bytes(file, entry.offset, entry.offset + 30);
      entry.dataStart = entry.offset + 30 + local.getUint16(26, true) + local.getUint16(28, true);
      return entry;
    }
    at += 46 + nameLength + extraLength + commentLength;
  }
  throw new Error("That zip doesn't have a CSV file in it. Pick song_lyrics.zip from the Genius dataset.");
}

// ---------- Reading the CSV rows ----------

async function readRows(file, onRow) {
  const entry = await findCsvEntry(file);
  let stream = file.slice(entry.dataStart, entry.dataStart + entry.compressedSize).stream();
  if (entry.method === 8) stream = stream.pipeThrough(new DecompressionStream("deflate-raw"));

  // Count the unzipped bytes as they go by, to report progress.
  let done = 0;
  let reported = -1;
  stream = stream.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      done += chunk.byteLength;
      const percent = Math.floor(done / entry.size * 100);
      if (percent !== reported) { reported = percent; self.postMessage({ type: "progress", percent }); }
      controller.enqueue(chunk);
    },
  }));

  const reader = stream.pipeThrough(new TextDecoderStream()).getReader();
  const parser = new CsvParser(onRow);
  let pending = [];
  let pendingLength = 0;
  for (;;) {
    const { value, done: finished } = await reader.read();
    if (!finished) { pending.push(value); pendingLength += value.length; }
    // Parse about 4 MB at a time: fewer, bigger pieces are faster than many small ones.
    if (pendingLength >= 4_000_000 || (finished && pending.length)) {
      parser.add(pending.join(""), finished);
      pending = [];
      pendingLength = 0;
    }
    if (finished) break;
  }
  parser.finish();
}

// A CSV reader that gets the text in pieces. A song's lyrics can be cut off
// at the end of a piece; then that row waits until the next piece arrives.
// It only builds strings for the columns it needs, which keeps it fast.
class CsvParser {
  constructor(onRow) {
    this.onRow = onRow;
    this.leftover = "";
    this.columns = null;  // column name -> position, from the header row
  }

  add(text, final) {
    const buf = this.leftover + text;
    this.leftover = buf.slice(this.parse(buf, final));
  }

  finish() {
    if (this.leftover.trim()) this.parse(this.leftover, true);
    this.leftover = "";
  }

  // Reads every complete row in buf. Returns where the first incomplete row starts.
  parse(buf, final) {
    const n = buf.length;
    let pos = 0;
    const starts = [];
    const ends = [];
    const quoted = [];
    while (pos < n) {
      const rowStart = pos;
      starts.length = ends.length = quoted.length = 0;
      for (;;) {
        if (buf.charCodeAt(pos) === 34) {  // a quoted field: runs to the next lone "
          let k = pos + 1;
          let close = -1;
          for (;;) {
            const j = buf.indexOf('"', k);
            if (j < 0 || (j + 1 >= n && !final)) break;  // the rest hasn't arrived yet
            if (buf.charCodeAt(j + 1) === 34) { k = j + 2; continue; }  // "" is a quote mark
            close = j;
            break;
          }
          if (close < 0) return rowStart;
          starts.push(pos + 1); ends.push(close); quoted.push(true);
          pos = close + 1;
          // Anything between the closing quote and the comma isn't valid CSV; skip it.
          while (pos < n && buf.charCodeAt(pos) !== 44 && buf.charCodeAt(pos) !== 10 && buf.charCodeAt(pos) !== 13) pos++;
          if (pos >= n && !final) return rowStart;
        } else {
          const fieldStart = pos;
          while (pos < n) {
            const c = buf.charCodeAt(pos);
            if (c === 44 || c === 10 || c === 13) break;
            pos++;
          }
          if (pos >= n && !final) return rowStart;
          starts.push(fieldStart); ends.push(pos); quoted.push(false);
        }
        const c = buf.charCodeAt(pos);
        if (c === 44) { pos++; continue; }  // comma: next field
        if (c === 13) pos++;
        if (buf.charCodeAt(pos) === 10) pos++;
        break;  // end of the row
      }
      this.row(buf, starts, ends, quoted);
    }
    return n;
  }

  row(buf, starts, ends, quoted) {
    const field = (i) => {
      if (i === undefined || i >= starts.length) return "";
      const text = buf.slice(starts[i], ends[i]);
      return quoted[i] ? text.replaceAll('""', '"') : text;
    };
    if (!this.columns) {
      this.columns = {};
      starts.forEach((_, i) => { this.columns[field(i)] = i; });
      if (this.columns.artist === undefined || this.columns.lyrics === undefined) {
        throw new Error("This CSV doesn't have artist and lyrics columns. Pick song_lyrics.zip from the Genius dataset.");
      }
      return;
    }
    const col = this.columns;
    this.onRow({
      artist: () => field(col.artist),
      song: () => ({ id: field(col.id), title: field(col.title), year: field(col.year), lyrics: field(col.lyrics) }),
    });
  }
}
