export default {
  stores: [
    // === Active: the two Brooklinen stores ===
    // Authenticate via offline Admin API tokens stored in
    // ~/.shopify-mcp/tokens/ (minted with the /connect-shopify-store skill).
    // Client credentials is blocked on these Shopify Plus stores
    // (400 shop_not_permitted), so no client_id/client_secret is set.
    // The env-var shape below makes both stores appear in listStoreIds()
    // without requiring actual env vars — resolveAccessToken() falls through
    // to the offline token file store automatically.
    {
      "brooklinen-tech-dev": "BROOKLINEN_TECH_DEV_DOMAIN",
      "brooklinen-tech-dev-token": "BROOKLINEN_TECH_DEV_TOKEN",
    },
    {
      "rvfpix-ea": "RVFPIX_EA_DOMAIN",
      "rvfpix-ea-token": "RVFPIX_EA_TOKEN",
    },

    // === Disabled: seed / staging / italist Shopify stores ===
    // ...(process.env.SEED_DEV_STORE_APP_CLIENT_ID
    //   ?
    //   [
    //     {
    //       "name": "seed-dev-store",
    //       "client_id": process.env.SEED_DEV_STORE_APP_CLIENT_ID ?? "",
    //       "client_secret": process.env.SEED_DEV_STORE_APP_CLIENT_SECRET ?? "",
    //     }
    //   ] : []),
    // ...(process.env.SEED_STAGING_APP_CLIENT_ID
    //   ?
    //   [
    //     {
    //       "name": "seed-staging",
    //       "client_id": process.env.SEED_STAGING_APP_CLIENT_ID ?? "",
    //       "client_secret": process.env.SEED_STAGING_APP_CLIENT_SECRET ?? "",
    //     }
    //   ]
    //   : []),
    // ...(process.env.ITALIST_SHOP_APP_CLIENT_ID
    //   ?
    //   [
    //     {
    //       "name": "italist-shop",
    //       "client_id": process.env.ITALIST_SHOP_APP_CLIENT_ID ?? "",
    //       "client_secret": process.env.ITALIST_SHOP_APP_CLIENT_SECRET ?? "",
    //     }
    //   ]
    //   : []),

    // === Disabled: seed Recharge stores ===
    // ...(process.env.SEED_STAGING_RECHARGE_API_TOKEN
    //   ?
    //   [
    //     {
    //       "name": "recharge-seed-staging",
    //       "access_token": process.env.SEED_STAGING_RECHARGE_API_TOKEN ?? "",
    //     }
    //   ]
    //   : []),
    // ...(process.env.SEED_DEV_STORE_RECHARGE_API_TOKEN
    //   ?
    //   [
    //     {
    //       "name": "recharge-seed-dev-store",
    //       "access_token": process.env.SEED_DEV_STORE_RECHARGE_API_TOKEN ?? "",
    //     }
    //   ]
    //   : []),
  ],
};
