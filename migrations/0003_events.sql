-- Даты зачётов, экзаменов, консультаций и дедлайнов, извлечённые ИИ из описания материала.
-- Храним JSON-массивом: [{"kind":"зачёт","subject":"БЖЧ","date":"2027-01-15","time":"10:00","place":"ауд. 305"}].
ALTER TABLE materials ADD COLUMN events TEXT NOT NULL DEFAULT '[]';
