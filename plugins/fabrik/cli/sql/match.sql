CREATE OR REPLACE TEMP TABLE weights AS
SELECT word, ln(1 + (SELECT count(*) FROM clean) / count(DISTINCT id)) AS weight
FROM (SELECT id, unnest(words) AS word FROM clean)
GROUP BY word;

CREATE OR REPLACE TEMP TABLE facts AS
SELECT id, source, object, 'email' AS rule, email AS value, 1.0 AS confidence FROM clean WHERE email IS NOT NULL
UNION ALL SELECT id, source, object, 'company_number', company_number, 1.0 FROM clean WHERE company_number IS NOT NULL
UNION ALL SELECT id, source, object, 'phone', phone, 0.95 FROM clean WHERE phone IS NOT NULL
UNION ALL SELECT id, source, object, 'code', code, 0.9 FROM clean WHERE code IS NOT NULL;

CREATE OR REPLACE TEMP TABLE exact AS
SELECT a.id AS a, b.id AS b, a.rule, a.confidence, [a.value] AS "values"
FROM facts a
JOIN facts b ON b.rule = a.rule AND b.value = a.value AND a.id < b.id AND (a.source <> b.source OR a.object <> b.object);

CREATE OR REPLACE TEMP TABLE record_words AS
SELECT DISTINCT r.id, r.source, r.object, r.word, w.weight
FROM (SELECT id, source, object, unnest(words) AS word FROM clean) r
JOIN weights w USING (word);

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
