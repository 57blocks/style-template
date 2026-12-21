package com.example.region.web;

import com.example.order.repository.OrderContract;
import com.example.platform.Paging;
import com.example.region.repository.RegionRepository;
import com.example.region.service.RegionService;
import com.example.web.WebConfig;
import java.util.List;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

class RegionControllerTest {
    private final OrderContract.Counted db = OrderContract.open();
    private final MockMvc mvc = MockMvcBuilders.standaloneSetup(
                    new RegionController(new RegionService(new RegionRepository(db.dataSource))),
                    new RootRegionController(new RegionService(new RegionRepository(db.dataSource))))
            .addInterceptors(WebConfig.interceptors())
            .build();

    @BeforeEach
    @AfterEach
    void resetTree() {
        OrderContract.reset(db.jdbc);
        OrderContract.resetRegions(db.jdbc);
    }

    @Test
    void regionTreeIntegrity() {
        OrderContract.assertTreeIntegrity("putRegion", "deleteRegion", OrderContract.regionApi(mvc, db.jdbc));
    }

    @Test
    void regionScopedWrites() {
        OrderContract.assertScopedWrites("putRegion", "deleteRegion", OrderContract.regionApi(mvc, db.jdbc));
    }

    @Test
    void regionWritesNaturallyIdempotent() {
        OrderContract.assertNaturallyIdempotent("putRegion", "deleteRegion", OrderContract.regionApi(mvc, db.jdbc));
    }

    @Test
    void regionWritesSafeUnderConcurrency() {
        OrderContract.assertConcurrentTreeWrites("putRegion", "deleteRegion", OrderContract.regionApi(mvc, db.jdbc));
    }

    @Test
    void listRegionsIsPaged() {
        OrderContract.assertPageBounds(
                "listRegions",
                Paging.MAX_PAGE_SIZE,
                Paging.DEFAULT_PAGE_SIZE,
                regionCount -> OrderContract.seedRegions(db.jdbc, regionCount),
                q -> OrderContract.getPageAs(
                        mvc, "/admin/regions", q, "code", OrderContract.regionAdmin(List.of(OrderContract.SEED_ROOT))));
    }

    @Test
    void listRegionsHasNoNPlusOne() {
        var service = new RegionService(new RegionRepository(db.counted));
        OrderContract.assertQueryBudget(
                "listRegions",
                1,
                db.count,
                n -> OrderContract.seedRegions(db.jdbc, n),
                () -> service.list(List.of(OrderContract.SEED_ROOT), Paging.MAX_PAGE_SIZE, null)
                        .items()
                        .size());
    }

    @Test
    void listRegionsIsRowScoped() {
        OrderContract.assertRowScoped("listRegions", OrderContract.createRegionIn(db.jdbc), (scopes, code) -> {
            var page = OrderContract.getPageAs(
                    mvc, "/admin/regions", "limit=100", "code", OrderContract.regionAdmin(scopes));
            return new OrderContract.Probe(page.status(), page.ids().contains(code));
        });
    }

    @Test
    void rootRegionWrites() {
        OrderContract.assertRootRegionWrites(
                "putRootRegion", "deleteRootRegion", OrderContract.rootApi(mvc), OrderContract.regionApi(mvc, db.jdbc));
    }

    @Test
    void listRegionsParentFilterStaysInScope() {
        OrderContract.assertScopedFilter(
                "listRegions",
                "parent",
                OrderContract.createRegionIn(db.jdbc),
                (scopes, query) -> OrderContract.getPageAs(
                        mvc, "/admin/regions", query, "code", OrderContract.regionAdmin(scopes)));
    }

    @Test
    void listRegionsDepthFilterStaysInScope() {
        OrderContract.assertDepthFilter(
                "listRegions",
                "depth",
                OrderContract.createRegionIn(db.jdbc),
                (scopes, query) -> OrderContract.getPageAs(
                        mvc, "/admin/regions", query, "code", OrderContract.regionAdmin(scopes)));
    }

    @Test
    void listRegionsPagesEverySortOrder() {
        OrderContract.assertSortedPaging(
                "listRegions",
                "sort",
                OrderContract.createRegionIn(db.jdbc),
                (scopes, query) -> OrderContract.getPageAs(
                        mvc, "/admin/regions", query, "code", OrderContract.regionAdmin(scopes)));
    }

    @Test
    void listRegionsSearchMatchesLiterally() {
        OrderContract.assertSearchFilter(
                "listRegions",
                "q",
                OrderContract.createRegionIn(db.jdbc),
                (scopes, query) -> OrderContract.getPageAs(
                        mvc, "/admin/regions", query, "code", OrderContract.regionAdmin(scopes)));
    }
}
