# Beta 5 Track A2: notes on knots for the docs (Track F)

Track A2 moved knots to indexed records (design §2.2). These 5 points are true in the code. The design does not say
them, or says them in another way. Put them in the knots guide, the backup page and the release notes.

## 1. A fix to a held knot needs a new backup at the next start

A knot over a new limit holds the move: the beta 4 catalog stays the authority (Tools → Extensions → Knots lists each
knot). When the owner fixes a knot, the catalog changes. The backup marker (`backup-verified.json`) then no longer
matches the catalog.

- **Try again** in the same server process moves the knots: that process checked the backup before the fix.
- **After a restart**, knots are read-only until the owner makes a new backup: stop the server, run
  `pi-pocket backup --verify`, start it again.

Tell the owner to fix the held knots and tap **Try again** before the next restart.

## 2. An empty catalog moves with no backup

When the beta 4 catalog has no knots and no links (or there is no catalog, as on a new server), nothing can be lost.
Beta 5 then moves at once and needs no backup marker. Only a catalog with knots or links needs a verified backup.

## 3. 2 of the 3 old documents stay live

After the move, `pocket.knot-catalog` keeps its last content and beta 5 never writes it again. `pocket.knot-roles`
(the `participate` roles) and `pocket.knot-retire` (the cleanup jobs of deleted knots) stay the only authority for
what they hold, in their beta 4 shape. They change as beta 5 runs: a sharing change prunes stale overlays, and a deleted
knot adds a cleanup job. "Byte-equal" holds for all 3 through the move, and for the catalog only after it.

## 4. Writes are slow near the cap

A host table is 1 Durable document that the server holds in memory. A commit that changes 1 row costs time in
proportion to the size of the table. Measured on the build machine with 100,000 knots: 1 knot write takes 60 to 170 ms.
Reads stay fast: a query's p95 was 1.2 to 5.1 ms at the cap, because the indexes narrow each query.

Limits: each of `@pocket:knots`, `@pocket:knot-subjects` and `@pocket:knot-links` holds at most 100,000 rows and
32 MiB. A typical knot takes about 291 bytes, so 100,000 knots take about 29 MB. Each knot holds at most 256 links and
256 grants; `name`, `description`, `summary` and `storageRef` hold at most 4,096 bytes each.

## 5. The server owner's full list reads every knot

The server owner has the admin role on every knot. A query with no type and no place for the owner therefore reads
every knot. A query by type or by place, and every query of another person or of an agent, reads only the knots that
its index paths reach. To list many knots as the owner, filter by type or place.
