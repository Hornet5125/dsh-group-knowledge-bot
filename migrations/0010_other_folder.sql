-- 0010_other_folder.sql
-- В корне архива рядом с семестрами появляется общая папка «Прочее» — вне семестров.
-- Переносим в неё заведомо не-учебные материалы активного семестра из папок «Видео»
-- и «Другое» (ролики, «всякое разное»). Учебные папки (История, Математика и т.п.)
-- не трогаем. Новые не-учебные материалы классификатор сразу кладёт в «Прочее / <раздел>».
--
-- Миграция устойчива к случаю, когда целевая категория «Прочее / ...» уже существует
-- (например, новый код успел сохранить не-учебный материал до применения миграции):
-- сначала цель создаётся при отсутствии, материалы переводятся на её id, и только
-- затем старые категории удаляются.

INSERT INTO categories (path, semester, subject, work, type, created_at)
SELECT 'Прочее' || substr(path, length('3 семестр') + 1),
       'Прочее',
       '',
       CASE
         WHEN instr(substr(path, length('3 семестр / ') + 1), ' / ') > 0
           THEN substr(substr(path, length('3 семестр / ') + 1), 1, instr(substr(path, length('3 семестр / ') + 1), ' / ') - 1)
         ELSE substr(path, length('3 семестр / ') + 1)
       END,
       CASE
         WHEN instr(substr(path, length('3 семестр / ') + 1), ' / ') > 0
           THEN substr(substr(path, length('3 семестр / ') + 1), instr(substr(path, length('3 семестр / ') + 1), ' / ') + 3)
         ELSE ''
       END,
       created_at
FROM categories
WHERE path = '3 семестр / Видео'
   OR path LIKE '3 семестр / Видео / %'
   OR path = '3 семестр / Другое'
   OR path LIKE '3 семестр / Другое / %'
ON CONFLICT(path) DO NOTHING;

UPDATE materials
SET category_id = (
  SELECT target.id
  FROM categories AS old
  JOIN categories AS target ON target.path = 'Прочее' || substr(old.path, length('3 семестр') + 1)
  WHERE old.id = materials.category_id
)
WHERE category_id IN (
  SELECT id FROM categories
  WHERE path = '3 семестр / Видео'
     OR path LIKE '3 семестр / Видео / %'
     OR path = '3 семестр / Другое'
     OR path LIKE '3 семестр / Другое / %'
);

DELETE FROM categories
WHERE path = '3 семестр / Видео'
   OR path LIKE '3 семестр / Видео / %'
   OR path = '3 семестр / Другое'
   OR path LIKE '3 семестр / Другое / %';

UPDATE materials
SET category_path = 'Прочее' || substr(category_path, length('3 семестр') + 1)
WHERE category_path = '3 семестр / Видео'
   OR category_path LIKE '3 семестр / Видео / %'
   OR category_path = '3 семестр / Другое'
   OR category_path LIKE '3 семестр / Другое / %';

CREATE INDEX IF NOT EXISTS idx_materials_category_path ON materials (category_path);
