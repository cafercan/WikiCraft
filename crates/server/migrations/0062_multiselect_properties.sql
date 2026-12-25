-- page properties with several labels: `value` is the list, `text_value` its labels joined by ", "
ALTER TABLE page_properties DROP CONSTRAINT page_properties_kind_check;
ALTER TABLE page_properties ADD CONSTRAINT page_properties_kind_check
    CHECK (kind IN ('text', 'number', 'date', 'user', 'select', 'multiselect', 'url', 'page'));
