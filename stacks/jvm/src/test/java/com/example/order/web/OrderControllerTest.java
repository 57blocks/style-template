package com.example.order.web;

import com.example.order.repository.OrderContract;
import com.example.order.repository.OrderRepository;
import com.example.order.service.OrderService;
import com.example.region.repository.RegionRepository;
import com.example.region.service.RegionService;
import com.example.region.web.RegionController;
import com.example.region.web.RootRegionController;
import com.example.payment.repository.PaymentRepository;
import com.example.payment.service.PaymentService;
import com.example.payment.web.PaymentController;
import com.example.web.WebConfig;
import org.junit.jupiter.api.Test;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

class OrderControllerTest {
    private final OrderContract.Counted db = OrderContract.open();
    private final OrderService service = new OrderService(new OrderRepository(db.jdbc));
    private final MockMvc mvc = MockMvcBuilders.standaloneSetup(
                    new OrderController(service), new AdminOrderController(service), new SupportOrderController(service),
                    new RegionController(new RegionService(new RegionRepository(db.dataSource))),
                    new RootRegionController(new RegionService(new RegionRepository(db.dataSource))),
                    new PaymentController(new PaymentService(new PaymentRepository(db.dataSource))))
            .addInterceptors(WebConfig.interceptors())
            .build();

    @Test
    void createOrderEndpointHonoursIdempotencyKey() {
        OrderContract.reset(db.jdbc);
        OrderContract.assertIdempotentEndpoint("createOrder",
                (caller, key, variant) -> OrderContract.post(mvc, "/orders", caller, key, variant),
                key -> db.jdbc.sql("SELECT count(*) FROM orders WHERE idempotency_key = :k")
                        .param("k", key).query(Integer.class).single());
    }

    @Test
    void listOrdersEndpointIsPaged() {
        OrderContract.assertPageBounds("listOrders", OrderService.MAX_PAGE_SIZE, OrderService.DEFAULT_PAGE_SIZE,
                n -> OrderContract.seedOrders(db.jdbc, n),
                q -> OrderContract.getPage(mvc, "/orders", OrderContract.ALICE, q));
    }

    @Test
    void everyRouteIsInTheSpecAndNeedsACaller() {
        OrderContract.assertRouteCoverage("../../contracts/api/openapi.yaml", OrderContract.routesOf(OrderController.class, AdminOrderController.class, SupportOrderController.class, RegionController.class, RootRegionController.class, PaymentController.class),
                (method, path) -> OrderContract.anonymous(mvc, method, path));
    }

    @Test
    void ordersAreOwnerScoped() {
        OrderContract.reset(db.jdbc);
        java.util.concurrent.atomic.AtomicInteger keys = new java.util.concurrent.atomic.AtomicInteger();
        java.util.function.Function<String, String> create =
                caller -> OrderContract.post(mvc, "/orders", caller, "owner-key-" + keys.incrementAndGet(), 0).id();
        OrderContract.assertOwnerScoped("getOrder", create,
                (caller, id) -> OrderContract.getAs(mvc, "/orders/" + id, caller, id));
        OrderContract.assertOwnerScoped("listOrders", create, (caller, id) -> {
            var page = OrderContract.getPage(mvc, "/orders", caller, "limit=100");
            return new OrderContract.Probe(page.status(), page.ids().contains(id));
        });
    }

    @Test
    void everyRouteEnforcesItsRoles() {
        OrderContract.assertRoleCoverage("../../contracts/api/openapi.yaml",
                OrderContract.routesOf(OrderController.class, AdminOrderController.class, SupportOrderController.class, RegionController.class, RootRegionController.class, PaymentController.class),
                (method, path, roles) -> OrderContract.authedAs(mvc, method, path, roles));
    }

    @Test
    void supportOrdersAreRegionScoped() {
        OrderContract.reset(db.jdbc);
        OrderContract.assertRowScoped("supportGetOrder", OrderContract.createInRegion(db.jdbc),
                (scopes, id) -> OrderContract.supportProbe(mvc, scopes, id));
    }

    @Test
    void recordPaymentIsDeduplicatedOnPaymentRef() {
        OrderContract.reset(db.jdbc);
        long orderId = db.jdbc.sql("INSERT INTO orders (status, owner_id) VALUES ('new', 'alice') RETURNING id").query(Long.class).single();
        OrderContract.assertNaturalKeyDedup("recordPayment", OrderContract.sendPayment(mvc, orderId), OrderContract.storedPayments(db.jdbc));
    }
}
