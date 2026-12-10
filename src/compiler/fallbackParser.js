import { validateAst } from "./astValidator.js";

function maskQuotesParensAndLists(text) {
  const quotes = [];
  let masked = text.replace(/"([^"]*)"/g, (_, inner) => {
    const idx = quotes.length;
    quotes.push(inner);
    return `__Q${idx}__`;
  });

  // Mask parenthetical clarifications like "(transfers, MFS cash-outs, card payments or bill payments)"
  const parens = [];
  masked = masked.replace(/\(([^()]*)\)/g, (_, inner) => {
    const idx = parens.length;
    parens.push(inner);
    return `__P${idx}__`;
  });

  // Mask list tails of `contains any of these, ignoring case: ...` and `is one/none of ...`
  // so commas / "and" / "or" inside list literals are never split as boolean clauses.
  // Case-sensitive item matching ensures lowercase English words of the next clause (e.g. ", and the amount")
  // are never swallowed into the list!
  const lists = [];
  const listItem = "(?:(?:sent\\s+(?:by|via|over)\\s+(?:NPSB|BEFTN|RTGS|INTERNAL))|point\\s+of\\s+sale|(?:the\\s+(?:string\\s+__Q\\d+__|number\\s+-?\\d+))|__Q\\d+__|-?\\d+|\\b(?:true|false)\\b|\\b[A-Z][A-Z0-9_+-]{1,}\\b)";
  const listSep = "(?:\\s*,\\s*(?:(?:or|and)\\s+)?|\\s+(?:or|and)\\s+)";
  const listRe = new RegExp(
    `\\b([Cc]ontains\\s+any\\s+of(?:\\s+these,\\s*ignoring\\s+case:)?|[Ii]s\\s+(?:one|none)\\s+of(?:\\s+these)?:?)\\s+(an\\s+empty\\s+list\\s+of\\s+values(?:,\\s*which\\s+is\\s+(?:always|never)\\s+true)?|${listItem}(?:${listSep}${listItem})*)`,
    "g"
  );
  masked = masked.replace(listRe, (_, opPrefix, listBody) => {
    const idx = lists.length;
    lists.push(listBody.trim());
    return `${opPrefix} __L${idx}__`;
  });

  return { masked, quotes, parens, lists };
}

function unmaskParens(str, parens) {
  return str.replace(/__P(\d+)__/g, (_, i) => `(${parens[Number(i)]})`);
}

function unmaskAll(str, quotes, parens, lists) {
  let out = str;
  out = out.replace(/__L(\d+)__/g, (_, i) => lists[Number(i)]);
  out = unmaskParens(out, parens);
  out = out.replace(/__Q(\d+)__/g, (_, i) => `"${quotes[Number(i)]}"`);
  return out;
}

function parseLiteral(raw, quotes) {
  const s = raw.trim().replace(/[.,;]+$/, "").trim();
  const strTyped = /^the string\s+__Q(\d+)__$/i.exec(s);
  if (strTyped) return quotes[Number(strTyped[1])];

  const numTyped = /^the number\s+(-?\d+)$/i.exec(s);
  if (numTyped) return Number(numTyped[1]);

  const qMatch = /^__Q(\d+)__$/.exec(s);
  if (qMatch) return quotes[Number(qMatch[1])];

  const railShort = /^sent\s+(?:by|via|over)\s+(NPSB|BEFTN|RTGS|INTERNAL)$/i.exec(s);
  if (railShort) return railShort[1].toUpperCase();
  if (/^internal\s+transfer$/i.test(s)) return "INTERNAL";
  if (/^transfer$/i.test(s)) return "TRANSFER";
  if (/^mfs\s+cash-?out$/i.test(s)) return "MFS_CASHOUT";
  if (/^card\s+payment$/i.test(s)) return "CARD_TXN";
  if (/^bill\s+payment$/i.test(s)) return "BILL_PAY";
  if (/^point\s+of\s+sale$/i.test(s)) return "POS";

  if (/^true$/i.test(s)) return true;
  if (/^false$/i.test(s)) return false;

  const numUnit = /^(-?\d+)(?:\s+(?:Taka|minutes?|days?|times?))?$/i.exec(s);
  if (numUnit) return Number(numUnit[1]);

  return s.replace(/^["']|["']$/g, "");
}

function parseListLiterals(raw, quotes, lists) {
  const expanded = raw.replace(/__L(\d+)__/g, (_, i) => lists[Number(i)]);
  const cleaned = expanded.trim().replace(/[.;]+$/, "");
  if (/empty list of values/i.test(cleaned)) return [];
  return cleaned
    .split(/\s*,\s*(?:(?:or|and)\s+)?|\s+(?:or|and)\s+/i)
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
    .map((item) => parseLiteral(item, quotes));
}

function extractOutcome(rawText) {
  let decision = null;
  if (/\bdecline(?:\s+it)?\b/i.test(rawText)) decision = "DECLINE";
  else if (/\bhold(?:\s+it)?\b/i.test(rawText)) decision = "HOLD";
  else if (/\bapprove(?:\s+it)?\b/i.test(rawText)) decision = "APPROVE";

  let reason = null;
  if (/\baccount takeover\b/i.test(rawText)) reason = "ACCOUNT_TAKEOVER";
  else if (/\bmule activity\b/i.test(rawText)) reason = "MULE_ACTIVITY";
  else if (/\bsocial engineering scam\b/i.test(rawText)) reason = "SOCIAL_ENGINEERING_SCAM";
  else if (/\bcard testing\b/i.test(rawText)) reason = "CARD_TESTING";
  else if (/\bdormant reactivation\b/i.test(rawText)) reason = "DORMANT_REACTIVATION";
  else if (/\bno fraud reason\b/i.test(rawText)) reason = "NONE";

  const freeze = decision === "DECLINE" && /\bfreeze the account\b/i.test(rawText);

  let stop = null;
  if (/\bdon['’]t check any further rules\b/i.test(rawText)) stop = true;
  else if (/\bkeep checking the rest\b/i.test(rawText)) stop = false;

  return { decision, reason, freeze, stop };
}

function isolateConditionText(rawText) {
  let s = rawText.trim();
  s = s
    .replace(
      /\s*(?:Once that matches,?\s*|And\s+)?(?:don['’]t check any further rules|keep checking the rest)\.?$/i,
      ""
    )
    .trim();

  // Form 1: "If <cond>, then <outcome>"
  const thenIdx = s.search(/,?\s*\bthen\b\s+(?:decline|hold|approve)\b/i);
  if (thenIdx !== -1) {
    return s.slice(0, thenIdx).trim().replace(/^if\s+/i, "").trim();
  }

  // Form 2: "<outcome> when <cond>"
  const whenMatch = /\bwhen\s+(.+)$/i.exec(s);
  if (whenMatch) {
    return whenMatch[1].trim();
  }

  // Form 3: "If <cond>, <outcome>"
  const commaOutcome = s.search(/,\s*(?:decline|hold|approve)\s+it\b/i);
  if (commaOutcome !== -1) {
    return s.slice(0, commaOutcome).trim().replace(/^if\s+/i, "").trim();
  }

  return s.replace(/^if\s+/i, "").trim();
}

function matchFact(subjectText) {
  const t = subjectText.toLowerCase();

  // --- Features (f.*) ---
  if (/sim\s*(?:was\s*)?swap/.test(t) && /minutes?\s*ago|since/.test(t)) return "f.mins_since_sim_swap";
  if (/device\s*change/.test(t) && /minutes?\s*ago|since/.test(t)) return "f.mins_since_device_change";
  if (/password\s*reset/.test(t) && /minutes?\s*ago|since/.test(t)) return "f.mins_since_reset";
  if (/failed\s*(?:to\s*)?log\s*in|failed\s*login/.test(t) && /minutes?\s*ago|since/.test(t)) return "f.mins_since_fail";
  if (/successful\s*log\s*in|logged\s*in/.test(t) && /minutes?\s*ago|since/.test(t)) return "f.mins_since_login";
  if (/outgoing\s*payment/.test(t) && /minutes?\s*ago|since/.test(t)) return "f.mins_since_out";

  if (/(?:reset\s*method|\bmethod\b.*password\s*reset)/.test(t) && /latest|last|earlier|previous/.test(t)) return "f.last_reset_method";
  if (/new\s*device/.test(t) && /latest|last|device\s*change/.test(t)) return "f.new_device";
  if (/memo/.test(t) && /latest|last|earlier|previous/.test(t) && /mfs|cash-?out/.test(t)) return "f.last_out_memo";
  if (/memo/.test(t) && /latest|last|earlier|previous/.test(t) && /transfer/.test(t)) return "f.last_memo";

  const winMatch = /(\d+)\s*minutes?/.exec(t);
  const win = winMatch ? Number(winMatch[1]) : null;

  if (win !== null) {
    // Check "outgoing payment" FIRST because its parenthetical lists all 4 kinds
    // (transfers, MFS cash-outs, card payments, bill payments).
    if (/outgoing\s*payment/.test(t)) {
      if (/sum|total/.test(t)) {
        if (win === 30 && /also\s*counts|including/.test(t)) return "f.out_sum_30m_inc";
        if ([15, 30, 60, 90].includes(win)) return `f.out_sum_${win}m`;
      } else {
        if (win === 60) return "f.out_cnt_60m";
        if ([10, 15, 20, 25, 30].includes(win)) return `f.out_count_${win}m`;
      }
      return "unknown.window_feature";
    }

    if (/agent/.test(t) && /different|distinct/.test(t) && win === 90) return "f.agents_90m";
    if (/bill\s*payment/.test(t) && win === 20) return "f.bills_20m";

    if (/card\s*payment/.test(t) && /(?:100|at most 100|__inner_small100__)/.test(t) && win === 10) {
      return "f.small_card_10m";
    }
    if (/card\s*payment/.test(t) && /largest|max/.test(t)) {
      if (win === 30) return "f.card_max_30m";
      if (win === 120) return "f.card_max_120m";
    }
    if (/card\s*payment/.test(t)) {
      if (win === 5) return "f.card_cnt_5m";
      if (win === 10) return "f.card_count_10m";
      if (win === 15) return "f.card_txn_15m";
      if (win === 30) return "f.card_30m";
    }

    if (/mfs\s*cash-?out/.test(t) && !/same\s*device/.test(t)) {
      if (/largest|max/.test(t) && win === 45) return "f.cash_max_45m";
      if (/customer/.test(t) && win === 60) return "f.cash_count_60m";
      if (win === 10) return "f.cashouts_10m";
    }

    if (/(different|distinct).*?(account|sender|payer)/.test(t) && /payee|counterparty/.test(t)) {
      if (win === 15) return "f.senders_15m";
      if (win === 30) return "f.cp_senders_30m";
      if (win === 60) {
        return /does not count|excluding\s+this\s+event/.test(t) ? "f.payers_60m" : "f.senders_to_cp_60m";
      }
    }

    if (/sum|total/.test(t) && /transfers?\s+or\s+logins?/.test(t) && win === 60) return "f.cust_amt_60m";
    if (/same\s*device/.test(t)) {
      if (/(?:10000|__inner_big10k__)/.test(t) && win === 60) return "f.dev_big_60m";
      if (/failed/.test(t) && win === 30) return "f.dev_fail_30m";
      if (/(different|distinct).*?customer/.test(t) && win === 60) return "f.dev_people_60m";
    }
    if (/(different|distinct).*?device/.test(t) && /customer/.test(t) && win === 60) return "f.devices_60m";

    if (/failed.*log\s*in|failed\s*login/.test(t)) {
      if (win === 25) return "f.failed_25m";
      if ([20, 30, 45, 60].includes(win)) return `f.failed_logins_${win}m`;
    }

    if (/sum|total/.test(t) && /never paid|new payee|first[\s_]seen|__inner_new_payee__/.test(t) && win === 90) return "f.out_new_sum_90m";
    if (/largest|max/.test(t) && /transfer/.test(t) && win === 60) return "f.tr_max_60m";

    return "unknown.window_feature";
  }

  // --- Built-in facts ---
  if (/available\s*balance|account\s*balance/.test(t)) return "account.balance";
  if (/dhaka\s*hour|hour\s*(?:in|of)\s*dhaka|hour\s*when/.test(t)) return "txn.hour";
  if (/percentage\s*of.*monthly|amount.*monthly\s*average/.test(t)) return "txn.amount_pct_of_monthly_avg";
  if (/home\s*(?:city|district|geo|location)|usual\s*city/.test(t) && /same|match|is\s*the|whether/.test(t)) return "txn.geo_is_home";
  if (/confirmed\s+(?:(?:this|the)\s+payee\s+)?(?:as\s+a?\s*)?fraud/i.test(t)) return "counterparty.confirmed_fraud";
  if (/added.*beneficiary|beneficiary.*minutes/.test(t)) return "counterparty.mins_since_beneficiary_add";
  if (/calendar\s*days.*first\s*paid|days\s*(?:ago|in\s*dhaka)?\s*(?:since.*)?first\s*paid|first\s*paid.*days/.test(t)) return "counterparty.first_seen_days";
  if (/whether\s*(?:the\s*)?payee\s*is\s*new|never\s*paid\s*before|payee\s+is\s+new/i.test(t)) return "counterparty.is_new";

  // --- Event fields ---
  if (/\bevent\s*type\b/.test(t)) return "event.type";
  if (/average\s*monthly\s*outgoing/.test(t)) return "event.customer.avg_monthly_out";
  if (/\bamount\b/.test(t)) return "event.amount";
  if (/\bsegment\b/.test(t)) return "event.customer.segment";
  if (/\bage\s*band\b/.test(t)) return "event.customer.age_band";
  if (/account\s*age/.test(t)) return "event.customer.account_age_days";
  if (/last\s*active|last\s*activity|inactive\s*days/.test(t)) return "event.customer.last_active_days";
  if (/home\s*(?:city|district|geo|location)/.test(t)) return "event.customer.home_geo";
  if (/\bcustomer\s*id\b/.test(t)) return "event.customer.id";
  if (/payee['’]?s?\s*account/.test(t)) return "event.counterparty.account_id";
  if (/payee['’]?s?\s*bank/.test(t)) return "event.counterparty.bank";
  if (/payee['’]?s?\s*name/.test(t)) return "event.counterparty.name";
  if (/date.*first\s*paid/.test(t)) return "event.counterparty.first_seen";
  if (/\baccount\s*id\b/.test(t)) return "event.account_id";
  if (/\bcard\s*id\b/.test(t)) return "event.card_id";
  if (/\bdevice\s*id\b/.test(t)) return "event.device_id";
  if (/\bmfs\s*agent\s*id\b|\bagent\s*id\b/.test(t)) return "event.agent_id";
  if (/\bmerchant\s*id\b/.test(t)) return "event.merchant.id";
  if (/\brail\b/.test(t)) return "event.rail";
  if (/\bmemo\b/.test(t)) return "event.memo";
  if (/merchant.*category|category.*merchant/.test(t)) return "event.merchant.category";
  if (/merchant.*country|country.*merchant/.test(t)) return "event.merchant.country";
  if (/entry\s*mode/.test(t)) return "event.entry_mode";
  if (/biller\s*category/.test(t)) return "event.biller_category";
  if (/source\s*country/.test(t)) return "event.source_country";
  if (/reset\s*method/.test(t)) return "event.method";
  if (/city\s*or\s*district|event\s*location|\bgeo\b/.test(t)) return "event.geo";

  return "unknown.unmapped";
}

function parseLeaf(maskedClause, quotes, parens, lists) {
  let mc = maskedClause.trim().replace(/[.,;]+$/, "").trim();
  const fullReadable = unmaskAll(mc, quotes, parens, lists);

  // Shorthand patterns from §1.7
  if (/^(?:it['’]?s|this\s+is|the\s+event\s+is)\s+(?:a\s+)?transfer\s+to\s+a\s+payee\s+(?:this\s+customer|they)\s+(?:has|have)\s+never\s+paid\s+before$/i.test(mc)) {
    return { fact: "counterparty.is_new", op: "eq", value: true };
  }

  const typeShortcuts = [
    [/^(?:it['’]?s|this\s+is|the\s+event\s+is)\s+(?:a\s+)?transfer$/i, "TRANSFER"],
    [/^(?:it['’]?s|this\s+is|the\s+event\s+is)\s+(?:a|an)\s+MFS\s+cash-?out$/i, "MFS_CASHOUT"],
    [/^(?:it['’]?s|this\s+is|the\s+event\s+is)\s+(?:a|an)\s+card\s+payment$/i, "CARD_TXN"],
    [/^(?:it['’]?s|this\s+is|the\s+event\s+is)\s+(?:a|an)\s+bill\s+payment$/i, "BILL_PAY"],
    [/^(?:it['’]?s|this\s+is|the\s+event\s+is)\s+(?:a|an)\s+login$/i, "LOGIN"],
  ];
  for (const [re, val] of typeShortcuts) {
    if (re.test(mc)) return { fact: "event.type", op: "eq", value: val };
  }

  // Published enum shorthands
  const railMatch = /\bsent\s+(?:by|via|over)\s+(NPSB|BEFTN|RTGS|INTERNAL)\b/i.exec(fullReadable);
  if (railMatch && !/\b(?:equals|is\s+not|one\s+of|none\s+of)\b/i.test(fullReadable)) {
    return { fact: "event.rail", op: "eq", value: railMatch[1].toUpperCase() };
  }

  const segmentShortcuts = [
    [/\belderly\s+customers?\b/i, "ELDERLY"],
    [/\bstudent\s+customers?\b/i, "STUDENT"],
    [/\bsalaried\s+customers?\b/i, "SALARIED"],
    [/\bbusiness\s+customers?\b/i, "BUSINESS"],
    [/\bexpat\s+family\s+customers?\b/i, "EXPAT_FAMILY"],
    [/\bgeneral\s+customers?\b/i, "GENERAL"],
  ];
  if (!/\bsegment\b/i.test(fullReadable)) {
    for (const [re, val] of segmentShortcuts) {
      if (re.test(fullReadable)) return { fact: "event.customer.segment", op: "eq", value: val };
    }
  }

  if (/\baged\s+60\s+or\s+more\b/i.test(fullReadable)) {
    return { fact: "event.customer.age_band", op: "eq", value: "60+" };
  }
  const ageRange = /\baged\s+(18-25|26-35|36-45|46-59)\b/i.exec(fullReadable);
  if (ageRange) {
    return { fact: "event.customer.age_band", op: "eq", value: ageRange[1] };
  }

  if (
    /\bconfirmed\s+(?:(?:this|the)\s+payee\s+)?(?:as\s+(?:a\s+)?)?fraud(?:ster|ulent)\b/i.test(fullReadable) &&
    !/\b(?:equals|is\s+equal\s+to|is\s+not|true|false|missing|null)\b/i.test(fullReadable)
  ) {
    return { fact: "counterparty.confirmed_fraud", op: "eq", value: true };
  }

  if (/\b(?:not\s+(?:at|from|in)\s+their\s+home|outside\s+their\s+home)\b/i.test(fullReadable)) {
    return { fact: "txn.geo_is_home", op: "eq", value: false };
  }
  if (/\b(?:made|happened)\s+in\s+the\s+customer['’]?s\s+usual\s+city(?:\s+or\s+district)?\b/i.test(fullReadable)) {
    return { fact: "txn.geo_is_home", op: "eq", value: true };
  }

  if (/\b(?:online\s+card\s+payment|used\s+online)\b/i.test(fullReadable) && !/\bentry\s+mode\b/i.test(fullReadable)) {
    return { fact: "event.entry_mode", op: "eq", value: "ONLINE" };
  }
  if (/\b(?:point\s+of\s+sale|at\s+a\s+pos)\b/i.test(fullReadable) && !/\bentry\s+mode\b/i.test(fullReadable)) {
    return { fact: "event.entry_mode", op: "eq", value: "POS" };
  }

  const simMatch = /SIM\s+was\s+swapped\s+(\d+)\s+minutes?\s+ago\s+or\s+less/i.exec(mc);
  if (simMatch) {
    return { fact: "f.mins_since_sim_swap", op: "lte", value: Number(simMatch[1]) };
  }

  // Mask inner feature filter thresholds before outer comparison operator extraction
  // so `f.dev_big_60m`, `f.small_card_10m`, and `f.out_new_sum_90m` do not hijack the outer operator.
  const opSearch = mc
    .replace(/whose\s+(?:event\.)?amount\s+is\s+(?:at\s+least\s+10000|10000\s*(?:Taka\s*)?or\s+more)\b/gi, "__INNER_BIG10K__")
    .replace(/whose\s+(?:event\.)?amount\s+is\s+(?:at\s+most\s+100|100\s*(?:Taka\s*)?or\s+less)\b/gi, "__INNER_SMALL100__")
    .replace(/whose\s+first[\s_]seen\s+date\s+is\s+missing\s+or\s+null\b/gi, "__INNER_NEW_PAYEE__");

  const factFrom = (part) => matchFact(unmaskParens(part, parens));

  let m;
  if ((m = /^(.+?)\s+is\s+missing\s+or\s+null$/i.exec(opSearch))) {
    return { fact: factFrom(m[1]), op: "is_missing", value: true };
  }
  if ((m = /^(.+?)\s+contains\s+any\s+of(?:\s+these,\s*ignoring\s+case:)?\s*(.+)$/i.exec(opSearch))) {
    return { fact: factFrom(m[1]), op: "contains_any", value: parseListLiterals(m[2], quotes, lists).map(String) };
  }
  if ((m = /^(.+?)\s+is\s+one\s+of(?:\s+these)?:?\s*(.+)$/i.exec(opSearch))) {
    return { fact: factFrom(m[1]), op: "in", value: parseListLiterals(m[2], quotes, lists) };
  }
  if ((m = /^(.+?)\s+is\s+none\s+of(?:\s+these)?:?\s*(.+)$/i.exec(opSearch))) {
    return { fact: factFrom(m[1]), op: "not_in", value: parseListLiterals(m[2], quotes, lists) };
  }
  if ((m = /^(.+?)\s+(?:is\s+not\s+equal\s+to|is\s+something\s+other\s+than)\s+(.+)$/i.exec(opSearch))) {
    return { fact: factFrom(m[1]), op: "neq", value: parseLiteral(m[2], quotes) };
  }
  if ((m = /^(-?\d+)\s+or\s+more\s+(.+)$/i.exec(opSearch))) {
    return { fact: factFrom(m[2]), op: "gte", value: Number(m[1]) };
  }
  if ((m = /^(.+?)\s+(?:was|is|has|made)?\s*at\s+least\s+(-?\d+)\b(.*)$/i.exec(opSearch))) {
    return { fact: factFrom(`${m[1]} ${m[3]}`), op: "gte", value: Number(m[2]) };
  }
  if ((m = /^(.+?)\s+(-?\d+)\s*((?:Taka|minutes?|times?|days?)?\s*(?:ago\s+)?)(?:or\s+more|or\s+later)\b(.*)$/i.exec(opSearch))) {
    return { fact: factFrom(`${m[1]} ${m[3]} ${m[4]}`), op: "gte", value: Number(m[2]) };
  }
  if ((m = /^(.+?)\s+(?:was|is)?\s*no\s+more\s+than\s+(-?\d+)\b(.*)$/i.exec(opSearch))) {
    return { fact: factFrom(`${m[1]} ${m[3]}`), op: "lte", value: Number(m[2]) };
  }
  if ((m = /^(.+?)\s+(-?\d+)\s*((?:Taka|minutes?|times?|days?)?\s*(?:ago\s+)?)or\s+less\b(.*)$/i.exec(opSearch))) {
    return { fact: factFrom(`${m[1]} ${m[3]} ${m[4]}`), op: "lte", value: Number(m[2]) };
  }
  if ((m = /^(.+?)\s+more\s+than\s+(-?\d+)\b(.*)$/i.exec(opSearch))) {
    return { fact: factFrom(`${m[1]} ${m[3]}`), op: "gt", value: Number(m[2]) };
  }
  if ((m = /^(.+?)\s+less\s+than\s+(-?\d+)\b(.*)$/i.exec(opSearch))) {
    return { fact: factFrom(`${m[1]} ${m[3]}`), op: "lt", value: Number(m[2]) };
  }
  if ((m = /^(.+?)\s+(?:equals|is\s+equal\s+to)\s+(.+)$/i.exec(opSearch))) {
    return { fact: factFrom(m[1]), op: "eq", value: parseLiteral(m[2], quotes) };
  }
  if ((m = /^(.+)\s+is\s+(.+)$/i.exec(opSearch))) {
    return { fact: factFrom(m[1]), op: "eq", value: parseLiteral(m[2], quotes) };
  }

  return null;
}

function splitTopLevel(text, regex) {
  const parts = text.split(regex).map((p) => p.trim()).filter(Boolean);
  return parts.length > 1 ? parts : null;
}

function parseConditionMasked(text, quotes, parens, lists) {
  let s = text.trim().replace(/^[.,;\s]+|[.,;\s]+$/g, "");
  if (!s) return null;

  if (/^all of an empty list of conditions/i.test(s)) return { all: [] };
  if (/^any(?: one)? of an empty list of conditions/i.test(s)) return { any: [] };

  // "it is not the case that ..."
  const notMatch = /^it is not the case that\s+(.+)$/i.exec(s);
  if (notMatch) {
    const child = parseConditionMasked(notMatch[1], quotes, parens, lists);
    return child ? { not: child } : null;
  }

  // "<N> things (come together)?:" or "all of these:"
  const allColon = /^(?:(?:two|three|four|five|\d+)\s+things(?:\s+come\s+together)?|all\s+of\s+these)\s*:\s*(.+)$/i.exec(s);
  if (allColon) {
    const cleaned = allColon[1].replace(/,\s*which\s+is\s+(?:always|never)\s+true\b/gi, "");
    const items = cleaned
      .split(/;\s*|,(?!\s*ignoring\s+case:)\s*(?:and\s+)?/i)
      .map((x) => x.trim())
      .filter(Boolean);
    const children = items.map((i) => parseConditionMasked(i, quotes, parens, lists));
    if (children.some((c) => !c)) return null;
    return { all: children };
  }

  const anyColon = /^any(?:\s+one)?\s+of\s+these\s*:\s*(.+)$/i.exec(s);
  if (anyColon) {
    const cleaned = anyColon[1].replace(/,\s*which\s+is\s+(?:always|never)\s+true\b/gi, "");
    const items = cleaned
      .split(/;\s*|,(?!\s*ignoring\s+case:)\s*(?:or\s+)?/i)
      .map((x) => x.trim())
      .filter(Boolean);
    const children = items.map((i) => parseConditionMasked(i, quotes, parens, lists));
    if (children.some((c) => !c)) return null;
    return { any: children };
  }

  // "and on top of both of those ..."
  const onTopSplit = splitTopLevel(s, /,?\s+and\s+on\s+top\s+of\s+both\s+of\s+those\s+/i);
  if (onTopSplit) {
    const children = onTopSplit.map((p) => parseConditionMasked(p, quotes, parens, lists));
    if (children.some((c) => !c)) return null;
    return { all: children };
  }

  // "either X or Y" (skip "or more", "or less", "or null")
  const eitherMatch = /^either\s+(.+?)\s+or\s+(?!(?:more|less|null)\b)(.+)$/i.exec(s);
  if (eitherMatch) {
    const left = parseConditionMasked(eitherMatch[1], quotes, parens, lists);
    const right = parseConditionMasked(eitherMatch[2], quotes, parens, lists);
    if (!left || !right) return null;
    return { any: [left, right] };
  }

  // "both X and Y"
  const bothMatch = /^both\s+(.+?)\s+and\s+(.+)$/i.exec(s);
  if (bothMatch) {
    const left = parseConditionMasked(bothMatch[1], quotes, parens, lists);
    const right = parseConditionMasked(bothMatch[2], quotes, parens, lists);
    if (!left || !right) return null;
    return { all: [left, right] };
  }

  // Top-level ", and "
  const commaAnd = splitTopLevel(s, /,\s+and\s+/i);
  if (commaAnd) {
    const children = commaAnd.map((p) => parseConditionMasked(p, quotes, parens, lists));
    if (children.some((c) => !c)) return null;
    return { all: children };
  }

  // Top-level ", or "
  const commaOr = splitTopLevel(s, /,\s+or\s+/i);
  if (commaOr) {
    const children = commaOr.map((p) => parseConditionMasked(p, quotes, parens, lists));
    if (children.some((c) => !c)) return null;
    return { any: children };
  }

  // Careful split on " and "
  const bareAnd = splitTopLevel(
    s,
    /\s+and\s+(?=(?:the|a|an|it['’]?s|this|their|either|both|it is not|sent|elderly|student|salaried|business|expat|general|aged)\b)/i
  );
  if (bareAnd) {
    const children = bareAnd.map((p) => parseConditionMasked(p, quotes, parens, lists));
    if (children.some((c) => !c)) return null;
    return { all: children };
  }

  // Careful split on " or " (avoid "or more", "or less", "or later", "or null", "or logins", "or transfers", "or district", "or MFS")
  const bareOr = splitTopLevel(s, /\s+or\s+(?!(?:more|less|later|null|bill\s*payments?|logins?|transfers?|district|mfs)\b)/i);
  if (bareOr) {
    const children = bareOr.map((p) => parseConditionMasked(p, quotes, parens, lists));
    if (children.some((c) => !c)) return null;
    return { any: children };
  }

  return parseLeaf(s, quotes, parens, lists);
}

/**
 * Deterministic rule-based fallback parser grounded in Rule Language §1.7 & §2.
 * Runs only if all LLM providers fail or time out.
 * Returns { ok: true, rule } or { ok: false }.
 */
export function parseRuleFallback(rawText) {
  if (typeof rawText !== "string" || rawText.trim().length === 0) {
    return { ok: false };
  }

  const outcome = extractOutcome(rawText);
  if (!outcome.decision || !outcome.reason || outcome.stop === null) {
    return { ok: false };
  }

  const condText = isolateConditionText(rawText);
  const { masked, quotes, parens, lists } = maskQuotesParensAndLists(condText);
  const when = parseConditionMasked(masked, quotes, parens, lists);
  if (!when) {
    return { ok: false };
  }

  const candidate = {
    when,
    then: {
      decision: outcome.decision,
      reason: outcome.reason,
      freeze: outcome.freeze,
    },
    stop: outcome.stop,
  };

  const validated = validateAst(candidate);
  if (!validated.ok) {
    return { ok: false };
  }
  return { ok: true, rule: validated.rule };
}
