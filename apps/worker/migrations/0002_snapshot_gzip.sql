-- Snapshots are stored gzip-compressed: a board's elements JSON can exceed D1's 2 MB row limit.
-- New rows leave elements_json empty; old rows keep their JSON and no elements_gz.
ALTER TABLE board_snapshots ADD COLUMN elements_gz BLOB;
