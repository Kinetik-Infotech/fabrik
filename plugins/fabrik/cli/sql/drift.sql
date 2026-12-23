SELECT coalesce(n.field, b.field) AS field,
  CASE WHEN b.field IS NULL THEN 'appeared' WHEN n.field IS NULL THEN 'disappeared' ELSE 'changed type' END AS change,
  b.type AS type_before, n.type AS type_now
FROM now n
FULL OUTER JOIN before b ON b.field = n.field
WHERE b.field IS NULL OR n.field IS NULL OR b.type IS DISTINCT FROM n.type
ORDER BY change, field;
