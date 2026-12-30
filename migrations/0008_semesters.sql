-- 0008_semesters.sql
-- Активный семестр — 3-й. Старые материалы и полки без семестра переносим
-- в папку «3 семестр / ...», «Без категории» — в «3 семестр / Без дисциплины».
-- Семестр определяется по первому сегменту пути (GLOB, а не подстрока «семестр»):
-- «2 Семестр / ...», «3 сем. / ...» остаются явными чужими/текущими семестрами.
-- Дальше новые материалы всегда сохраняются с семестром из CURRENT_SEMESTER.

-- Неканонические варианты активного семестра в первом сегменте («3 Семестр», «3 сем.», «3 сем»)
-- приводим к канону «3 семестр»: SQL-фильтр ищет ровно канонический префикс «3 семестр / ».
UPDATE materials
SET category_path = '3 семестр' || CASE WHEN instr(category_path, ' / ') > 0
                                        THEN substr(category_path, instr(category_path, ' / '))
                                        ELSE '' END
WHERE (CASE WHEN instr(category_path, ' / ') > 0
            THEN substr(category_path, 1, instr(category_path, ' / ') - 1)
            ELSE category_path END) GLOB '3[ ]*[Сс][еЕ][мМ][еЕ][сС][тТ][рР]*'
   OR (CASE WHEN instr(category_path, ' / ') > 0
            THEN substr(category_path, 1, instr(category_path, ' / ') - 1)
            ELSE category_path END) GLOB '3[ ]*[Сс][еЕ][мМ][.]*'
   OR (CASE WHEN instr(category_path, ' / ') > 0
            THEN substr(category_path, 1, instr(category_path, ' / ') - 1)
            ELSE category_path END) GLOB '3[ ]*[Сс][еЕ][мМ]';

UPDATE materials
SET category_path = '3 семестр / ' || category_path
WHERE category_path <> ''
  AND category_path <> 'Без категории'
  AND NOT (
    (CASE WHEN instr(category_path, ' / ') > 0
          THEN substr(category_path, 1, instr(category_path, ' / ') - 1)
          ELSE category_path END) GLOB '[0-9]*[Сс][еЕ][мМ][еЕ][сС][тТ][рР]*'
    OR (CASE WHEN instr(category_path, ' / ') > 0
          THEN substr(category_path, 1, instr(category_path, ' / ') - 1)
          ELSE category_path END) GLOB '[0-9]*[Сс][еЕ][мМ][.]*'
    OR (CASE WHEN instr(category_path, ' / ') > 0
          THEN substr(category_path, 1, instr(category_path, ' / ') - 1)
          ELSE category_path END) GLOB '[0-9]*[Сс][еЕ][мМ]'
  );

UPDATE materials
SET category_path = '3 семестр / Без дисциплины'
WHERE category_path IS NULL OR category_path = '' OR category_path = 'Без категории';

-- Категория «Без категории» могла существовать: сливаем её с «3 семестр / Без дисциплины»,
-- не падая на UNIQUE(path), если целевая строка уже создана.
INSERT INTO categories (path, semester, subject, work, type, created_at)
SELECT '3 семестр / Без дисциплины', '3 семестр', 'Без дисциплины', '', '',
       COALESCE((SELECT MIN(created_at) FROM categories WHERE path = 'Без категории'), 0)
WHERE EXISTS (SELECT 1 FROM categories WHERE path = 'Без категории')
ON CONFLICT(path) DO NOTHING;

UPDATE materials
SET category_id = (SELECT id FROM categories WHERE path = '3 семестр / Без дисциплины')
WHERE category_id IN (SELECT id FROM categories WHERE path = 'Без категории');

DELETE FROM categories WHERE path = 'Без категории';

UPDATE categories
SET path = '3 семестр / ' || path,
    semester = '3 семестр'
WHERE path <> ''
  AND path <> 'Без категории'
  AND NOT (
    (CASE WHEN instr(path, ' / ') > 0
          THEN substr(path, 1, instr(path, ' / ') - 1)
          ELSE path END) GLOB '[0-9]*[Сс][еЕ][мМ][еЕ][сС][тТ][рР]*'
    OR (CASE WHEN instr(path, ' / ') > 0
          THEN substr(path, 1, instr(path, ' / ') - 1)
          ELSE path END) GLOB '[0-9]*[Сс][еЕ][мМ][.]*'
    OR (CASE WHEN instr(path, ' / ') > 0
          THEN substr(path, 1, instr(path, ' / ') - 1)
          ELSE path END) GLOB '[0-9]*[Сс][еЕ][мМ]'
  );

CREATE INDEX IF NOT EXISTS idx_materials_category_path ON materials (category_path);
