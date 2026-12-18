package com.example.region.web;

import com.example.order.repository.OrderContract;
import com.example.region.repository.RegionRepository;
import com.example.region.service.RegionService;
import com.example.web.WebConfig;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

/**
 * Roots created by an upsert that never looks at the existing row (a code under a parent is
 * silently moved to the top) and deleted with a plain DELETE (any region; one in use is a 500, not
 * a 409). BE-021 must catch both.
 */
class BadRootRegionsTest {
    private final OrderContract.Counted db = OrderContract.open();
    private final MockMvc mvc = MockMvcBuilders.standaloneSetup(
                    new RegionController(new RegionService(new RegionRepository(db.dataSource))))
            .addInterceptors(WebConfig.interceptors())
            .build();

    @BeforeEach
    @AfterEach
    void resetTree() {
        OrderContract.reset(db.jdbc);
        OrderContract.resetRegions(db.jdbc);
    }

    private int sloppyPutRoot(String code) {
        boolean created = db.jdbc.sql("INSERT INTO regions (code, parent) VALUES (:c, NULL)"
                        + " ON CONFLICT (code) DO UPDATE SET parent = NULL RETURNING (xmax = 0)")
                .param("c", code)
                .query(Boolean.class)
                .single();
        return created ? 201 : 200;
    }

    /** A plain DELETE: any region, and a region in use fails as a 500. */
    private int sloppyDeleteRoot(String code) {
        try {
            return db.jdbc.sql("DELETE FROM regions WHERE code = :c").param("c", code).update() == 0 ? 404 : 204;
        } catch (RuntimeException e) {
            return 500;
        }
    }

    @Test
    void badRootRegionsUpsertMoves() {
        var roots = new OrderContract.RootApi() {
            @Override
            public int put(String code) {
                return sloppyPutRoot(code);
            }

            @Override
            public int delete(String code) {
                return sloppyDeleteRoot(code);
            }
        };
        OrderContract.assertRootRegionWrites("putRootRegion", "deleteRootRegion", roots, OrderContract.regionApi(mvc, db.jdbc));
    }

    /** A careful create (checks the existing row, no lock): only the plain DELETE is wrong. */
    private int carefulPutRoot(String code) {
        var parent = db.jdbc.sql("SELECT parent FROM regions WHERE code = :c").param("c", code)
                .query((rs, n) -> java.util.Optional.ofNullable(rs.getString("parent"))).optional();
        if (parent.isPresent()) {
            return parent.get().isPresent() ? 409 : 200;
        }
        if (!code.matches("^[a-z][a-z0-9-]{1,30}$")) {
            return 400;
        }
        db.jdbc.sql("INSERT INTO regions (code, parent) VALUES (:c, NULL)").param("c", code).update();
        return 201;
    }

    @Test
    void badRootRegionsPlainDelete() {
        var roots = new OrderContract.RootApi() {
            @Override
            public int put(String code) {
                return carefulPutRoot(code);
            }

            @Override
            public int delete(String code) {
                return sloppyDeleteRoot(code);
            }
        };
        OrderContract.assertRootRegionWrites("putRootRegion", "deleteRootRegion", roots, OrderContract.regionApi(mvc, db.jdbc));
    }
}
