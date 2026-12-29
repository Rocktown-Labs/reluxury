INSERT OR IGNORE INTO categories (id, name, slug, description, sort_order, is_active)
SELECT
  'cat-bottoms',
  'Bottoms',
  'bottoms',
  'Pants, skirts, shorts, and other lower-body styles.',
  6,
  1
WHERE NOT EXISTS (
  SELECT 1 FROM categories
  WHERE lower(trim(name)) = 'bottoms' OR lower(trim(slug)) = 'bottoms'
);
