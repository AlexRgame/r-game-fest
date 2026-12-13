-- 2026-12-14: registration age groups reduced to 6–8 and 9–13.
-- Moves players from the old groups into the new ones.
UPDATE players SET age = '9–13' WHERE age IN ('9–11', '12–14');
