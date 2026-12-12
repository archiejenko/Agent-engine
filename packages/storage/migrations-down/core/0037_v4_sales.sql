-- Reverses 0037_v4_sales (local and test use only).
DROP INDEX offer_links_touch;
DROP TABLE offer_links;
DROP TRIGGER opportunity_sales_no_delete;
DROP TRIGGER opportunity_sales_no_update;
DROP INDEX opportunity_sales_business;
DROP INDEX opportunity_sales_opportunity;
DROP TABLE opportunity_sales;
