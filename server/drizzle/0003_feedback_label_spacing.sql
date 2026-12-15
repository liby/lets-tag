UPDATE feedback AS f
SET label = left(f.label, -2) || right(f.label, 1)
WHERE f.label ~ ' [粉黑]$'
  AND NOT EXISTS (
    SELECT 1 FROM feedback AS existing
    WHERE existing.uid = f.uid AND existing.install = f.install
      AND existing.label = left(f.label, -2) || right(f.label, 1)
  );
