-- The match job's queries, over the table clean: one row for each record of the job's objects, its values cleaned by
-- normalise.mjs, with id, source, object, key, name, words, email, phone, company_number, code and postcode.
--
-- First, how much each name word counts: a word in few records counts for more than one in many, as ln(1 + records /
-- records holding the word). This statement alone also gives the normalise tests their weights.
CREATE OR REPLACE TEMP TABLE weights AS
SELECT word, ln(1 + (SELECT count(*) FROM clean) / count(DISTINCT id)) AS weight
FROM (SELECT id, unnest(words) AS word FROM clean)
GROUP BY word;

-- Each record's exact values that name one thing, with how sure a shared one makes a match: email and company number
-- first, then phone, then the systems' own codes.
CREATE OR REPLACE TEMP TABLE facts AS
SELECT id, source, object, 'email' AS rule, email AS value, 1.0 AS confidence FROM clean WHERE email IS NOT NULL
UNION ALL SELECT id, source, object, 'company_number', company_number, 1.0 FROM clean WHERE company_number IS NOT NULL
UNION ALL SELECT id, source, object, 'phone', phone, 0.95 FROM clean WHERE phone IS NOT NULL
UNION ALL SELECT id, source, object, 'code', code, 0.9 FROM clean WHERE code IS NOT NULL;

-- Pairs of records in two different objects that share one of those values.
CREATE OR REPLACE TEMP TABLE exact AS
SELECT a.id AS a, b.id AS b, a.rule, a.confidence, [a.value] AS "values"
FROM facts a
JOIN facts b ON b.rule = a.rule AND b.value = a.value AND a.id < b.id AND (a.source <> b.source OR a.object <> b.object);

-- Each record's name words, with their weights.
CREATE OR REPLACE TEMP TABLE record_words AS
SELECT DISTINCT r.id, r.source, r.object, r.word, w.weight
FROM (SELECT id, source, object, unnest(words) AS word FROM clean) r
JOIN weights w USING (word);

-- Pairs of records in two different objects whose names share a word: how alike the names are, from 0 to 1, as twice
-- the weight of the words they share over the weight of both names' words, and whether they share a postcode.
CREATE OR REPLACE TEMP TABLE named AS
WITH totals AS (SELECT id, sum(weight) AS total FROM record_words GROUP BY id),
shared AS (
  SELECT a.id AS a, b.id AS b, sum(a.weight) AS shared
  FROM record_words a
  JOIN record_words b ON b.word = a.word AND a.id < b.id AND (a.source <> b.source OR a.object <> b.object)
  GROUP BY a.id, b.id
)
SELECT s.a, s.b, 2 * s.shared / (ta.total + tb.total) AS likeness,
  ca.postcode IS NOT NULL AND ca.postcode = cb.postcode AS same_postcode,
  ca.name AS a_name, cb.name AS b_name, ca.postcode
FROM shared s
JOIN totals ta ON ta.id = s.a
JOIN totals tb ON tb.id = s.b
JOIN clean ca ON ca.id = s.a
JOIN clean cb ON cb.id = s.b;

-- Each pair once, by its surest rule. A name match with the same postcode reaches 0.9 when the names are at least 0.8
-- alike; without a postcode it stays below 0.9, for match_judge. A pair below 0.5 is left out.
SELECT a, b, rule, confidence, "values"
FROM (
  SELECT *, row_number() OVER (PARTITION BY a, b ORDER BY confidence DESC, tier) AS n
  FROM (
    SELECT a, b, rule, confidence, "values", 1 AS tier FROM exact
    UNION ALL
    SELECT a, b,
      CASE WHEN same_postcode THEN 'name_postcode' ELSE 'name' END,
      round(CASE WHEN same_postcode THEN 0.5 + 0.5 * likeness ELSE 0.85 * likeness END, 3),
      CASE WHEN same_postcode THEN [a_name, b_name, postcode] ELSE [a_name, b_name] END,
      2
    FROM named
  )
)
WHERE n = 1 AND confidence >= 0.5
ORDER BY confidence DESC, a, b;
