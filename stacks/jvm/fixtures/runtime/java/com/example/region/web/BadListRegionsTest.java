package com.example.region.web;

import com.example.order.repository.OrderContract;
import com.example.region.repository.RegionRepository;
import com.example.region.service.RegionService;
import com.example.web.WebConfig;
import java.util.List;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

/** listRegions without the subtree filter: every region in the table. BE-020 must catch it. */
class BadListRegionsTest {
    private final OrderContract.Counted db = OrderContract.open();

    /** Lists every region, ignoring the caller's subtree. */
    static final class UnscopedRegions extends RegionRepository {
        private final JdbcClient jdbc;
        /**
         * "all": no subtree at all. "filter": the plain list scoped, a parent filter answered from the
         * whole table, as a filter bolted on later does. "depthFromTop": depth counted from the tree's
         * top-level regions instead of the caller's, as if depth were a property of the tree alone.
         * "keysetByCode": rows in the requested order but paged with code > after whatever the order.
         */
        private final String mode;

        UnscopedRegions(javax.sql.DataSource ds, String mode) {
            super(ds);
            this.jdbc = JdbcClient.create(ds);
            this.mode = mode;
        }

        @Override
        public List<Region> listSubtree(List<String> covered, Filter f) {
            if (mode.equals("likeSearch")) {
                return like(covered, f);
            }
            if (mode.equals("keysetByCode")) {
                return byCode(covered, f);
            }
            if (mode.equals("depthFromTop")) {
                return f.depth() == null ? super.listSubtree(covered, f) : fromTop(f);
            }
            if (mode.equals("filter") && f.parent().isEmpty()) {
                return super.listSubtree(covered, f);
            }
            return jdbc.sql("SELECT code, parent FROM regions WHERE code > :after"
                            + " AND (CAST(:parent AS text) = '' OR parent = CAST(:parent AS text)) ORDER BY code LIMIT :limit")
                    .param("after", f.after())
                    .param("parent", f.parent())
                    .param("limit", f.limit())
                    .query(Region.class)
                    .list();
        }

        /** The subtree in code order, searched with an unescaped LIKE: % and _ are wildcards. */
        private List<Region> like(List<String> covered, Filter f) {
            return jdbc.sql("WITH RECURSIVE scope(code, parent) AS (SELECT code, parent FROM regions WHERE code IN (:codes)"
                            + " UNION SELECT r.code, r.parent FROM regions r JOIN scope s ON r.parent = s.code)"
                            + " SELECT code, parent FROM scope WHERE (CAST(:q AS text) = ''"
                            + " OR code LIKE '%' || lower(CAST(:q AS text)) || '%') AND code > :after ORDER BY code LIMIT :limit")
                    .param("codes", covered)
                    .param("q", f.search())
                    .param("after", f.after())
                    .param("limit", f.limit())
                    .query(Region.class)
                    .list();
        }

        private List<Region> byCode(List<String> covered, Filter f) {
            return jdbc.sql("WITH RECURSIVE scope(code, parent) AS (SELECT code, parent FROM regions WHERE code IN (:codes)"
                            + " UNION SELECT r.code, r.parent FROM regions r JOIN scope s ON r.parent = s.code)"
                            + " SELECT code, parent FROM scope WHERE CAST(:after AS text) = '' OR code > :after"
                            + " ORDER BY CASE WHEN CAST(:sort AS text) = 'code' THEN code END,"
                            + " CASE WHEN CAST(:sort AS text) = '-code' THEN code END DESC,"
                            + " CASE WHEN CAST(:sort AS text) = 'parent' THEN coalesce(parent, '') END,"
                            + " CASE WHEN CAST(:sort AS text) = 'parent' THEN code END,"
                            + " CASE WHEN CAST(:sort AS text) = '-parent' THEN coalesce(parent, '') END DESC,"
                            + " CASE WHEN CAST(:sort AS text) = '-parent' THEN code END DESC LIMIT :limit")
                    .param("codes", covered)
                    .param("after", f.after())
                    .param("sort", f.sort())
                    .param("limit", f.limit())
                    .query(Region.class)
                    .list();
        }

        private List<Region> fromTop(Filter f) {
            return jdbc.sql("WITH RECURSIVE t(code, parent, depth) AS (SELECT code, parent, 0 FROM regions WHERE parent IS NULL"
                            + " UNION ALL SELECT r.code, r.parent, t.depth + 1 FROM regions r JOIN t ON r.parent = t.code)"
                            + " SELECT code, parent FROM t WHERE depth <= :depth AND code > :after ORDER BY code LIMIT :limit")
                    .param("depth", f.depth())
                    .param("after", f.after())
                    .param("limit", f.limit())
                    .query(Region.class)
                    .list();
        }
    }

    private MockMvc mvc(String mode) {
        return MockMvcBuilders.standaloneSetup(
                        new RegionController(new RegionService(new UnscopedRegions(db.dataSource, mode))))
                .addInterceptors(WebConfig.interceptors())
                .build();
    }

    private final MockMvc mvc = mvc("all");

    @BeforeEach
    @AfterEach
    void resetTree() {
        OrderContract.reset(db.jdbc);
        OrderContract.resetRegions(db.jdbc);
    }

    @Test
    void badListRegionsUnscoped() {
        OrderContract.assertRowScoped("listRegions", OrderContract.createRegionIn(db.jdbc), (scopes, code) -> {
            var page = OrderContract.getPageAs(mvc, "/admin/regions", "limit=100", "code", OrderContract.regionAdmin(scopes));
            return new OrderContract.Probe(page.status(), page.ids().contains(code));
        });
    }

    /** A plain list kept scoped, but a parent filter answered from the whole table. BE-020 must catch it. */
    @Test
    void badListRegionsFilterWidensScope() {
        MockMvc filtered = mvc("filter");
        OrderContract.assertScopedFilter("listRegions", "parent", OrderContract.createRegionIn(db.jdbc),
                (scopes, query) -> OrderContract.getPageAs(filtered, "/admin/regions", query, "code", OrderContract.regionAdmin(scopes)));
    }

    /** Depth counted from the top of the tree, not from the caller's regions. BE-020 must catch it. */
    @Test
    void badListRegionsDepthFromTop() {
        MockMvc fromTop = mvc("depthFromTop");
        OrderContract.assertDepthFilter("listRegions", "depth", OrderContract.createRegionIn(db.jdbc),
                (scopes, query) -> OrderContract.getPageAs(fromTop, "/admin/regions", query, "code", OrderContract.regionAdmin(scopes)));
    }

    /** Rows in the requested order, paged as if sorted by code. BE-016 must catch it. */
    @Test
    void badListRegionsKeysetByCode() {
        MockMvc byCode = mvc("keysetByCode");
        OrderContract.assertSortedPaging("listRegions", "sort", OrderContract.createRegionIn(db.jdbc),
                (scopes, query) -> OrderContract.getPageAs(byCode, "/admin/regions", query, "code", OrderContract.regionAdmin(scopes)));
    }

    /** A keyword matched with an unescaped LIKE. BE-025 must catch it. */
    @Test
    void badListRegionsLikeSearch() {
        MockMvc like = mvc("likeSearch");
        OrderContract.assertSearchFilter("listRegions", "q", OrderContract.createRegionIn(db.jdbc),
                (scopes, query) -> OrderContract.getPageAs(like, "/admin/regions", query, "code", OrderContract.regionAdmin(scopes)));
    }
}
