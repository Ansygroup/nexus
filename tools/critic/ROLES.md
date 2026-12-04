# Role template for the page critic

One page, six readers. Each role answers the same five questions so the answers can be compared across roles.

Roles (owner's list, 2026-12-04):
1. **Ordinary visitor**: landed from a link, no context. What is this place? Would I stay?
2. **Designer**: hierarchy, typography, spacing, motion, polish, colour, mobile layout.
3. **Buyer**: wants to order/book/buy. Are menu, prices, hours, phone, address, a way to act visible and obvious?
4. **Stranger**: no connection, no interest. Ten seconds: does anything land? Anything confusing or off-putting?
5. **Owner (the client paying for the site)**: does this win customers, protect the brand, look worth the money?
6. **Web engineer / designer**: performance, console errors, broken assets, mobile overflow, tap targets, fonts, accessibility basics, animation cost.

Questions per role:
- What did I understand in the first screen?
- What confused me, and where (which screenshot number and viewport)?
- What worked?
- Score 1-10.
- Top 3 fixes, most important first.

Rules:
- Only what is visible in the screenshots or measured in `audit.json`. If something cannot be judged, say so.
- Confusion must point at a concrete element and viewport, not a general feeling.
- A finding that appears in 2+ roles is listed once in the cross-role section with the roles that share it.
- State plainly that these are an agent's role-played readings of screenshots, not real visitors and not a separate model.
