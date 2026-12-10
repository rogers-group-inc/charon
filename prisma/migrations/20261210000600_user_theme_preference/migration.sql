-- Business rule 21 (polaris rule 216): the theme an account chose in the
-- account menu's Themes dialog, stored on the user so every browser it signs
-- in on paints the same one. NULL means "never chosen", which is every
-- existing account: the server default (setting ui.defaultTheme) applies to
-- them, and with no server default each browser keeps the time-of-day theme
-- it had.

-- AlterTable
ALTER TABLE "users" ADD COLUMN "theme_preference" JSONB;
