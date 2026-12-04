-- The profile job's query: one row for each field of the view src, which reads one object's copies. Each row gives the
-- field's name and type, how many rows leave it empty (no value, or only spaces), how many distinct values it holds,
-- whether it is a likely key (a value in every row, and no two rows the same), the average length of its values in
-- characters, how many of its values hold a line break, and 5 sample values, the most common first, each cut to 200
-- characters. Fields keep the order the copies give them. Data mapper types a field long text from avg_length and
-- with_lines.
WITH cells AS (
  SELECT field, value
  FROM (UNPIVOT (SELECT COLUMNS(*)::VARCHAR FROM src) ON COLUMNS(*) INTO NAME field VALUE value)
  WHERE trim(value) <> ''
),
counts AS (
  SELECT field, count(*) AS filled, count(DISTINCT value) AS distinct_values,
    round(avg(length(value)))::BIGINT AS avg_length, count(*) FILTER (WHERE value LIKE '%' || chr(10) || '%') AS with_lines
  FROM cells GROUP BY field
),
common AS (
  SELECT field, value, count(*) AS times, row_number() OVER (PARTITION BY field ORDER BY count(*) DESC, value) AS n
  FROM cells GROUP BY field, value
),
samples AS (
  SELECT field, list(left(value, 200) ORDER BY n) AS samples FROM common WHERE n <= 5 GROUP BY field
),
fields AS (
  SELECT row_number() OVER () AS position, column_name AS field, column_type AS type FROM (DESCRIBE src)
)
SELECT f.field, f.type, r.rows,
  r.rows - coalesce(c.filled, 0) AS empty,
  coalesce(c.distinct_values, 0) AS distinct_values,
  r.rows > 0 AND coalesce(c.filled, 0) = r.rows AND coalesce(c.distinct_values, 0) = r.rows AS likely_key,
  coalesce(c.avg_length, 0) AS avg_length,
  coalesce(c.with_lines, 0) AS with_lines,
  coalesce(s.samples, []::VARCHAR[]) AS samples
FROM fields f
CROSS JOIN (SELECT count(*) AS rows FROM src) r
LEFT JOIN counts c USING (field)
LEFT JOIN samples s USING (field)
ORDER BY f.position;
