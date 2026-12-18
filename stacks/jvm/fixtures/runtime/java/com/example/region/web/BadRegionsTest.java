package com.example.region.web;

import com.example.order.repository.OrderContract;
import com.example.region.repository.RegionRepository;
import com.example.web.CallerInterceptor;
import com.example.web.CallerInterceptor.RequiresRole;
import com.example.web.WebConfig;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestAttribute;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;

/**
 * Runs the region contracts against a region controller that skips one golden check at a time.
 * Each variant must FAIL with its rule; the all-checks variant must pass.
 */
class BadRegionsTest {
    record Checks(boolean scope, boolean protectRoots, boolean integrity, boolean upsert, boolean lock, long pauseMillis) {
        Checks with(boolean lockOn, long pause) {
            return new Checks(scope, protectRoots, integrity, upsert, lockOn, pause);
        }
    }

    static final Checks GOLDEN = new Checks(true, true, true, true, true, 0);

    @RestController
    @RequiresRole("region-admin")
    static class SloppyRegions {
        private final RegionRepository repo;
        private final JdbcClient jdbc;
        private final Checks c;

        SloppyRegions(RegionRepository repo, JdbcClient jdbc, Checks c) {
            this.repo = repo;
            this.jdbc = jdbc;
            this.c = c;
        }

        /** Runs fn inside the tree lock's transaction when c.lock, else straight on the pool. */
        private ResponseEntity<?> locked(java.util.function.Supplier<ResponseEntity<?>> fn) {
            return c.lock() ? repo.inTreeLock(fn) : fn.get();
        }

        private void pause() {
            try {
                Thread.sleep(c.pauseMillis());
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
        }

        private boolean writable(List<String> covered, String code) {
            return !c.scope() || (repo.subtree(covered).contains(code) && (!c.protectRoots() || !covered.contains(code)));
        }

        @PutMapping("/admin/regions/{code}")
        ResponseEntity<?> put(@RequestAttribute(CallerInterceptor.REGIONS) List<String> covered,
                @PathVariable("code") String code, @RequestBody Map<String, String> body) {
            String parent = body.get("parent");
            return locked(() -> putLocked(covered, code, parent));
        }

        private ResponseEntity<?> putLocked(List<String> covered, String code, String parent) {
            boolean exists = repo.exists(code);
            if (c.scope() && (!repo.subtree(covered).contains(parent) || (exists && !writable(covered, code)))) {
                return ResponseEntity.notFound().build();
            }
            if (c.integrity() && exists && repo.subtree(List.of(code)).contains(parent)) {
                return ResponseEntity.status(HttpStatus.CONFLICT).build();
            }
            pause();
            try {
                if (c.upsert()) {
                    return ResponseEntity.status(repo.upsert(code, parent) ? 201 : 200).build();
                }
                jdbc.sql("INSERT INTO regions (code, parent) VALUES (:c, :p)").param("c", code).param("p", parent).update();
                return ResponseEntity.status(201).build();
            } catch (RuntimeException e) {
                return ResponseEntity.internalServerError().build();
            }
        }

        @DeleteMapping("/admin/regions/{code}")
        ResponseEntity<?> delete(@RequestAttribute(CallerInterceptor.REGIONS) List<String> covered, @PathVariable("code") String code) {
            return locked(() -> deleteLocked(covered, code));
        }

        private ResponseEntity<?> deleteLocked(List<String> covered, String code) {
            if (!repo.exists(code) || !writable(covered, code)) {
                return ResponseEntity.notFound().build();
            }
            if (c.integrity() && repo.inUse(code)) {
                return ResponseEntity.status(HttpStatus.CONFLICT).build();
            }
            pause();
            try {
                repo.delete(code);
                return ResponseEntity.noContent().build();
            } catch (RuntimeException e) {
                return ResponseEntity.internalServerError().build();
            }
        }
    }

    private final OrderContract.Counted db = OrderContract.open();

    @BeforeEach
    @AfterEach
    void resetTree() {
        OrderContract.reset(db.jdbc);
        OrderContract.resetRegions(db.jdbc);
    }

    private OrderContract.RegionApi api(Checks c) {
        MockMvc mvc = MockMvcBuilders.standaloneSetup(new SloppyRegions(new RegionRepository(db.dataSource), db.jdbc, c))
                .addInterceptors(WebConfig.interceptors())
                .build();
        return OrderContract.regionApi(mvc, db.jdbc);
    }

    @Test
    void badRegionsNoIntegrity() {
        OrderContract.assertTreeIntegrity("putRegion", "deleteRegion", api(new Checks(true, true, false, true, true, 0)));
    }

    @Test
    void badRegionsNoScope() {
        OrderContract.assertScopedWrites("putRegion", "deleteRegion", api(new Checks(false, true, true, true, true, 0)));
    }

    @Test
    void badRegionsRootsWritable() {
        OrderContract.assertScopedWrites("putRegion", "deleteRegion", api(new Checks(true, false, true, true, true, 0)));
    }

    @Test
    void badRegionsInsertNotUpsert() {
        OrderContract.assertNaturallyIdempotent("putRegion", "deleteRegion", api(new Checks(true, true, true, false, true, 0)));
    }

    @Test
    void regionsHarnessIsGoldenBad() {
        OrderContract.assertTreeIntegrity("putRegion", "deleteRegion", api(GOLDEN));
    }

    @Test
    void badRegionsNoLock() {
        OrderContract.assertConcurrentTreeWrites("putRegion", "deleteRegion", api(GOLDEN.with(false, 50)));
    }

    @Test
    void regionsHarnessLockedWithPauseBad() {
        OrderContract.assertConcurrentTreeWrites("putRegion", "deleteRegion", api(GOLDEN.with(true, 50)));
    }
}
