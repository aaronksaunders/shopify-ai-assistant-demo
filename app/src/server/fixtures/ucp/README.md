# UCP MCP response fixtures

Response bodies of `POST https://{shop}/api/ucp/mcp` (JSON-RPC `tools/call`, read-only tools only),
pretty-printed. The `pawpine-*` files describe a fictional store: their shape is that of a real response,
but the store, IDs, images and descriptions are made up. The `test-store-sample-*` files were captured
2026-12-10 from a Shopify development store holding Shopify's sample data. The catalog payload is returned as a JSON string in
`result.content[0].text`, which is kept as-is.

All requests use `meta.ucp-agent.profile` =
`https://shopify.dev/ucp/agent-profiles/examples/2026-08-25/valid-with-capabilities.json`.

## pawpine.example.com

| File | Tool | `catalog` arguments |
|---|---|---|
| `pawpine-search_catalog-harness.json` | search_catalog | `{"query": "harness", "pagination": {"limit": 3}}` |
| `pawpine-get_product-by-id.json` | get_product | `{"id": "gid://shopify/Product/9000000000001"}` |
| `pawpine-get_product-selected-unavailable.json` | get_product | `{"id": "gid://shopify/Product/9000000000001", "selected": [{"name": "Color", "label": "Oxford"}], "filters": {"available": false}}` |
| `pawpine-lookup_catalog-by-ids.json` | lookup_catalog | `{"ids": ["gid://shopify/Product/9000000000001"]}` |
| `pawpine-get_product-error-invalid-id.json` | get_product | `{"id": "not-a-real-id"}` |

## test-store-sample.myshopify.com

| File | Tool | `catalog` arguments |
|---|---|---|
| `test-store-sample-search_catalog-snowboard.json` | search_catalog | `{"query": "snowboard", "pagination": {"limit": 3}}` |
| `test-store-sample-get_product-by-id.json` | get_product | `{"id": "gid://shopify/Product/8206745534599"}` |
| `test-store-sample-get_product-selected-unavailable.json` | get_product | `{"id": "gid://shopify/Product/8206745534599", "selected": [{"name": "Title", "label": "Default Title"}], "filters": {"available": false}}` |
| `test-store-sample-lookup_catalog-by-ids.json` | lookup_catalog | `{"ids": ["gid://shopify/Product/8206745534599"]}` |
| `test-store-sample-get_product-error-invalid-id.json` | get_product | `{"id": "not-a-real-id"}` |

## Notes

- The invalid-id error comes back as HTTP 200 with `result.isError: true` and `ucp.status: "error"`
  (code `product_not_found`, severity `unrecoverable`), not as a JSON-RPC error.
- On pawpine, `get_product` without `selected` returned 1 variant. With `selected` Color=Oxford and
  `filters.available: false` it returned 4 variants.
- On test-store-sample, both get_product calls returned 1 variant, since the product has only a single
  "Default Title" option.
