package com.example.order.web;

import com.example.order.repository.OrderContract;
import com.example.region.repository.RegionRepository;
import com.example.web.CallerInterceptor;
import com.example.web.CallerInterceptor.RequiresRole;
import com.example.web.WebConfig;
import java.util.List;
import java.util.Map;
import java.util.function.Function;
import org.junit.jupiter.api.Test;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestAttribute;
import org.springframework.web.bind.annotation.RestController;

/**
 * Runs the row-scope contract against five broken support lookups, each getting one part of BE-020
 * wrong. Every one must FAIL with BE-020.
 */
class BadRowScopeTest {
    /** The SQL a variant runs and the regions it binds, chosen from the caller's regions. */
    record Plan(String sql, List<String> regions) {}

    static final String IN_SCOPE = RegionRepository.REGION_SCOPE_SQL
            + " SELECT id FROM orders WHERE id = :id AND region IN (SELECT code FROM scope)";
    static final String ANY = "SELECT id FROM orders WHERE id = :id";
    static final String EXACT = "SELECT id FROM orders WHERE id = :id AND region IN (:regions)";
    static final String UPWARDS = "WITH RECURSIVE scope(code) AS (SELECT code FROM regions WHERE code IN (:regions)"
            + " UNION SELECT r.parent FROM regions r JOIN scope s ON r.code = s.code WHERE r.parent IS NOT NULL)"
            + " SELECT id FROM orders WHERE id = :id AND region IN (SELECT code FROM scope)";

    @RestController
    @RequiresRole(CallerInterceptor.ROLE_SUPPORT)
    static class BadSupportController {
        private final JdbcClient jdbc;
        private final Function<List<String>, Plan> pick;

        BadSupportController(JdbcClient jdbc, Function<List<String>, Plan> pick) {
            this.jdbc = jdbc;
            this.pick = pick;
        }

        @GetMapping("/support/orders/{id}")
        ResponseEntity<?> get(@RequestAttribute(CallerInterceptor.REGIONS) List<String> regions, @PathVariable("id") long id) {
            Plan plan = pick.apply(regions);
            if (plan.sql().contains(":regions") && plan.regions().isEmpty()) {
                return ResponseEntity.notFound().build();
            }
            var spec = jdbc.sql(plan.sql()).param("id", id);
            if (plan.sql().contains(":regions")) {
                spec = spec.param("regions", plan.regions());
            }
            return spec.query(Long.class).optional()
                    .<ResponseEntity<?>>map(found -> ResponseEntity.ok(Map.of("id", found, "status", "new")))
                    .orElseGet(() -> ResponseEntity.notFound().build());
        }
    }

    private final OrderContract.Counted db = OrderContract.open();

    private void run(Function<List<String>, Plan> pick) {
        OrderContract.reset(db.jdbc);
        MockMvc mvc = MockMvcBuilders.standaloneSetup(new BadSupportController(db.jdbc, pick))
                .addInterceptors(WebConfig.interceptors())
                .build();
        OrderContract.assertRowScoped("supportGetOrder", OrderContract.createInRegion(db.jdbc),
                (scopes, id) -> OrderContract.supportProbe(mvc, scopes, id));
    }

    @Test
    void badRowScopeIgnored() {
        run(r -> new Plan(ANY, r));
    }

    @Test
    void badRowScopeMissingMeansAll() {
        run(r -> new Plan(r.isEmpty() ? ANY : IN_SCOPE, r));
    }

    @Test
    void badRowScopeFirstOnly() {
        run(r -> new Plan(IN_SCOPE, r.subList(0, Math.min(1, r.size()))));
    }

    @Test
    void badRowScopeExactOnly() {
        run(r -> new Plan(EXACT, r));
    }

    @Test
    void badRowScopeWrongDirection() {
        run(r -> new Plan(UPWARDS, r));
    }
}
