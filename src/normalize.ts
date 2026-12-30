// Different spellings of the same skill. The key is what we store and show.
const SKILL_ALIASES: Record<string, string[]> = {
  JavaScript: ["js"],
  TypeScript: ["ts"],
  Python: [],
  Java: [],
  "C++": ["cpp"],
  "C#": ["csharp"],
  C: [],
  Go: ["golang"],
  Rust: [],
  PHP: [],
  Ruby: [],
  Kotlin: [],
  Swift: [],
  Dart: [],
  SQL: [],
  HTML: ["html5"],
  CSS: ["css3"],
  "Tailwind CSS": ["tailwind"],
  "Node.js": ["node", "nodejs"],
  Express: ["express.js", "expressjs"],
  NestJS: ["nest.js"],
  React: ["react.js", "reactjs"],
  "React Native": [],
  "Next.js": ["nextjs"],
  Vue: ["vue.js", "vuejs"],
  Angular: [],
  Django: [],
  Flask: [],
  FastAPI: [],
  Flutter: [],
  PostgreSQL: ["postgres"],
  MongoDB: ["mongo"],
  MySQL: [],
  SQLite: [],
  Redis: [],
  Firebase: [],
  Docker: [],
  Kubernetes: ["k8s"],
  Git: [],
  AWS: [],
  Linux: [],
  Figma: [],
  Excel: [],
  Pandas: [],
  PyTorch: [],
  TensorFlow: [],
};

// Also everyday English words, so in free text they only count when capitalised.
const CASE_SENSITIVE = new Set(["C", "Go", "Express", "Swift", "Excel"]);

const canonicalByAlias = new Map<string, string>();
for (const [skill, aliases] of Object.entries(SKILL_ALIASES)) {
  for (const alias of [skill, ...aliases]) canonicalByAlias.set(alias.toLowerCase(), skill);
}

// Longest first, so "React Native" wins over "React".
const skillPattern = new RegExp(
  `(?<![\\w.])(?:${[...canonicalByAlias.keys()]
    .sort((a, b) => b.length - a.length)
    .map((alias) => alias.replace(/[.+]/g, "\\$&"))
    .join("|")})(?![\\w+#]|\\.\\w)`,
  "gi",
);

/** Known skills mentioned anywhere in a piece of text, in canonical spelling. */
export function findSkills(text: string): string[] {
  // Nothing else in the text, as in "learned go", so it cannot be the everyday word.
  const exact = knownSkill(text);
  if (exact) return [exact];

  const found = new Set<string>();
  for (const [match] of text.matchAll(skillPattern)) {
    const skill = canonicalByAlias.get(match.toLowerCase())!;
    const isEverydayWord = CASE_SENSITIVE.has(skill) && match.toLowerCase() === skill.toLowerCase();
    if (!isEverydayWord || match === skill) found.add(skill);
  }
  return [...found];
}

/** "ts" -> "TypeScript". Returns undefined when the whole text is not a known skill. */
export function knownSkill(text: string): string | undefined {
  return canonicalByAlias.get(text.trim().toLowerCase());
}

export function cleanName(name: string): string {
  return name.replace(/[\s\0]+/g, " ").trim().replace(/^(?:an?|the|my)\s+/i, "");
}

/** Comparison key, so "Discord bot", "discord-bot" and "a Discord Bot" are one item. */
export function nameKey(name: string): string {
  return cleanName(name)
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}+#.]+/gu, " ")
    .replace(/\.(?=\s|$)/g, "")
    .trim();
}
