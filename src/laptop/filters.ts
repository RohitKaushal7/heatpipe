/** One filter of an ffmpeg graph. An option without a name stands where ffmpeg expects it. */
export type Filter = { name: string; options: [key: string | null, value: string][] };

/** The next word up to one of these characters, as ffmpeg reads it: '…' is taken as it is, and \ takes the next character so. */
function word(text: string, at: number, ends: string): { word: string; at: number } {
  let i = at;
  while (/\s/.test(text[i] ?? "")) i++;
  let out = "";
  let kept = 0; // (blanks at the end go, but not those in quotes)
  while (i < text.length && !ends.includes(text[i]!)) {
    const c = text[i++]!;
    if (c === "\\" && i < text.length) out += text[i++];
    else if (c === "'") {
      const end = text.indexOf("'", i);
      out += text.slice(i, end < 0 ? undefined : end);
      i = end < 0 ? text.length : end + 1;
    } else {
      out += c;
      if (/\s/.test(c)) continue;
    }
    kept = out.length;
  }
  return { word: out.slice(0, kept), at: i };
}

/** The filters of a graph, as `[0:v]scale=1280:-2,drawtext=text='a, b'[v]`. */
export function filtersOf(graph: string): Filter[] {
  const found: Filter[] = [];
  for (let at = 0; at < graph.length; ) {
    const c = graph[at]!;
    if (/[\s,;\]]/.test(c)) at++;
    else if (c === "[") at = graph.indexOf("]", at) + 1 || graph.length;
    else {
      const name = word(graph, at, "=,;[");
      ({ at } = name);
      const options: Filter["options"] = [];
      if (graph[at] === "=") {
        const all = word(graph, at + 1, "[],;");
        ({ at } = all);
        for (let i = 0; i < all.word.length; i++) {
          const key = all.word.slice(i).match(/^\s*(\/?\w+)\s*=/);
          const value = word(all.word, i + (key?.[0].length ?? 0), ":");
          options.push([key?.[1] ?? null, value.word]);
          i = value.at;
        }
      }
      if (name.word) found.push({ name: name.word.replace(/@.*$/, ""), options });
      else at++;
    }
  }
  return found;
}
