import { cleanName, findSkills, knownSkill } from "../normalize.ts";
import type { ExtractedItem, Extraction } from "./schema.ts";

type Kind = "ignore" | "goal-" | "interest-" | "activity-" | "goal+" | "interest+" | "experience+" | "skill+";

// The verb that appears first in a clause decides its meaning. On a tie the earlier rule wins,
// which is why the negative forms come first.
const RULES: [Kind, RegExp][] = [
  ["goal-", /\b(?:no longer|don't|do not|not)(?: really)? (?:want|wanna|plan|aim|hope|looking for)(?: to)?\b/i],
  ["interest-", /\b(?:(?:no longer|not)(?: really)? (?:interested in|into|enjoy)|lost interest in|(?:don't|do not|no longer)(?: really)? (?:like|love|enjoy))\b/i],
  ["activity-", /\b(?:changed my mind (?:about|on)|dropped|quit|left(?! (?:school|home|class|work) (?:early|late)\b)|gave up(?: on)?|(?:stopped|no longer)(?: (?:using|use|doing|do|learning|learn|playing|play))?)\b/i],
  ["ignore", /\b(?:not|never|(?:do|does|did|have|has|had|is|are|was|were|ca|could|wo|would)n't|cannot)\b/i],
  ["goal+", /\b(?:want|wants|wanna|hope|plan|planning|aim|aiming|goal is|looking for|would like|'d like|dream of)(?: to)?\b/i],
  ["interest+", /\b(?:interested in|into|love|enjoy|like|curious about|passionate about|fascinated by)\b/i],
  ["experience+", /\b(?:built|made(?! (?:an? |some |many )?(?:mistakes?|friends?|progress|sure)\b)|created|joined|started(?! (?:using|learning|to)\b)|won|finished|completed|launched|worked (?:on|at|as)|working (?:on|at|as)|volunteered (?:at|for|with)|interned at|developed|published|led|organi[sz]ed)\b/i],
  ["skill+", /\b(?:learned|learnt|learning|know|use|using|used|studied|studying|practi[cs]ed|practi[cs]ing|good at|familiar with|improved|teaching myself)\b/i],
];

// "changed my mind about X": these words suggest that X was a goal rather than an activity.
const GOAL_WORDS = /^(?:becoming|being|getting|learning|studying|working)\b|\b(?:internship|job|career|degree|scholarship)\b/i;

const FILLER_END = /\s+(?:now|recently|anymore|any more|instead|today|yesterday|again|lately|too|as well|(?:this|last) (?:week|month|year|semester|summer))$/i;
const PRONOUN_START = /^(?:i|i'm|i've|it|it's|we|they|he|she|this|that|there|my|then|so)\b/i;

function cleanObject(text: string): string {
  let result = text
    .split(/\s(?:because|so that|since|which|that|when|while|after|before)\s/i)[0]!
    .replace(/^[\s:,'"-]+|[\s:,'"-]+$/g, "");
  while (FILLER_END.test(result)) result = result.replace(FILLER_END, "");
  return cleanName(result);
}

function cleanGoal(text: string): string {
  return cleanName(cleanObject(text).replace(/^(?:to )?(?:get|getting|find|land|become|becoming|be|being)\s+/i, ""));
}

function readClause(clause: string): { kind: Kind; verb: string; object: string } | undefined {
  let first: { kind: Kind; verb: string; object: string; index: number } | undefined;
  for (const [kind, pattern] of RULES) {
    const match = pattern.exec(clause);
    if (match && (!first || match.index < first.index)) {
      first = { kind, verb: match[0], object: clause.slice(match.index + match[0].length), index: match.index };
    }
  }
  return first;
}

/**
 * A free, offline stand-in for an AI model. It splits a note into clauses and reads each one by
 * its verb. When it is unsure it extracts nothing: a missing item is easier to fix than a wrong one.
 */
export function extractWithRules(note: string): Extraction {
  const items: ExtractedItem[] = [];
  const add = (category: ExtractedItem["category"], name: string, action: ExtractedItem["action"] = "add") => {
    const isOnlyPronoun = /^(?:it|this|that|them|one)$/i.test(name);
    if (/[\p{L}\p{N}]/u.test(name) && !isOnlyPronoun && name.length <= 120) items.push({ category, name, action });
  };

  const text = note.replace(/[‘’]/g, "'").replace(/\s+/g, " ");
  let replacesPreviousGoal = /\bchanged my mind\b(?! (?:about|on)\b)/i.test(text);

  for (const sentence of text.split(/[.!?;]+(?=\s|$)/)) {
    let previous: Kind | undefined;

    // The capturing group keeps the separators, at the odd positions.
    const parts = sentence.split(/(,\s*(?:and |but |then )?|\s(?:and|but|then)\s)/i);
    for (let i = 0; i < parts.length; i += 2) {
      const clause = parts[i]!.trim();
      if (!clause) continue;

      let current = readClause(clause);
      const isListItem = !current && clause.split(" ").length <= 3 && !PRONOUN_START.test(clause);
      if (isListItem && previous) {
        // "want to learn Rust and Go" is one goal, not two.
        const lastItem = items.at(-1);
        if (previous === "goal+" && lastItem?.category === "goal" && /^\sand\s$/i.test(parts[i - 1] ?? "")) {
          lastItem.name += ` and ${cleanObject(clause)}`;
          continue;
        }
        // "learned React, Node and Docker": later items share the first verb.
        current = { kind: previous, verb: "", object: clause };
      }
      previous = current?.kind;
      if (!current) continue;

      const object = cleanObject(current.object);
      switch (current.kind) {
        case "goal-":
          add("goal", cleanGoal(current.object), "remove");
          break;
        case "interest-":
          add("interest", object, "remove");
          break;
        case "activity-": {
          const skill = knownSkill(object);
          if (/^changed my mind/i.test(current.verb) && GOAL_WORDS.test(object)) {
            add("goal", cleanGoal(object), "remove");
            break;
          }
          add(skill ? "skill" : "experience", skill ?? object, "remove");
          break;
        }
        case "goal+": {
          // "want X instead of Y" names the goal that is being dropped.
          const [wanted, dropped] = current.object.split(/\s(?:instead of|rather than)\s/i);
          if (dropped) add("goal", cleanGoal(dropped), "remove");
          else if (/\binstead\b/i.test(clause)) replacesPreviousGoal = true;
          add("goal", cleanGoal(wanted!));
          break;
        }
        case "interest+":
          add("interest", object);
          break;
        case "experience+": {
          // "Discord bot in TypeScript" -> "Discord bot"
          const tail = /\s(?:in|using|with)\s(.+)$/i.exec(object);
          const tools = tail ? findSkills(tail[1]!) : [];
          for (const skill of new Set([...findSkills(object), ...tools])) add("skill", skill);
          const hasToolTail = tail !== null && tools.length > 0;
          const name = hasToolTail ? object.slice(0, tail.index) : object;
          if (!knownSkill(name)) add("experience", name);
          // In "a chat app using React and Firebase", what follows is another tool, not a project.
          if (hasToolTail) previous = "skill+";
          break;
        }
        case "skill+":
          for (const skill of findSkills(object)) add("skill", skill);
          break;
        case "ignore":
          break;
      }
    }
  }

  return { items: items.slice(0, 30), replacesPreviousGoal };
}
