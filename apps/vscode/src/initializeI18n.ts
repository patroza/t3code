import { initializeGT } from "gt-i18n";

// client-runtime builds its errors with gt-i18n messages, which throw until GT is set up.
// The extension ships English only, so no catalogs load.
void initializeGT({ defaultLocale: "en" });
