package com.example.order.web;

import com.example.order.repository.OrderContract;
import com.example.order.repository.OrderRepository;
import com.example.order.service.OrderService;
import com.example.payment.repository.PaymentRepository;
import com.example.payment.service.PaymentService;
import com.example.payment.web.PaymentController;
import com.example.platform.Paging;
import com.example.region.repository.RegionRepository;
import com.example.region.service.RegionService;
import com.example.region.web.RegionController;
import com.example.region.web.RootRegionController;
import com.example.web.WebConfig;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Function;
import org.junit.jupiter.api.Test;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

class OrderControllerTest {
    private static final Class<?>[] CONTROLLERS = {
        OrderController.class,
        AdminOrderController.class,
        SupportOrderController.class,
        RegionController.class,
        RootRegionController.class,
        PaymentController.class
    };

    private final OrderContract.Counted db = OrderContract.open();
    private final OrderService service = new OrderService(new OrderRepository(db.jdbc));
    private final MockMvc mvc = MockMvcBuilders.standaloneSetup(
                    new OrderController(service),
                    new AdminOrderController(service),
                    new SupportOrderController(service),
                    new RegionController(new RegionService(new RegionRepository(db.dataSource))),
                    new RootRegionController(new RegionService(new RegionRepository(db.dataSource))),
                    new PaymentController(new PaymentService(new PaymentRepository(db.dataSource))))
            .addInterceptors(WebConfig.interceptors())
            .build();

    @Test
    void createOrderEndpointHonoursIdempotencyKey() {
        OrderContract.reset(db.jdbc);
        OrderContract.Send send = (caller, key, variant) -> OrderContract.post(mvc, "/orders", caller, key, variant);
        OrderContract.assertIdempotentEndpoint(
                "createOrder",
                send,
                key -> db.jdbc
                        .sql("SELECT count(*) FROM orders WHERE idempotency_key = :k")
                        .param("k", key)
                        .query(Integer.class)
                        .single());
        OrderContract.assertReplayReturnsStored(
                "createOrder",
                send,
                (id, status) -> db.jdbc
                        .sql("UPDATE orders SET status = :status WHERE id = :id")
                        .param("status", status)
                        .param("id", Long.parseLong(id))
                        .update());
    }

    @Test
    void listOrdersEndpointIsPaged() {
        OrderContract.assertPageBounds(
                "listOrders",
                Paging.MAX_PAGE_SIZE,
                Paging.DEFAULT_PAGE_SIZE,
                orderCount -> OrderContract.seedOrders(db.jdbc, orderCount),
                query -> OrderContract.getPage(mvc, "/orders", OrderContract.ALICE, query));
    }

    @Test
    void everyRouteIsInTheSpecAndNeedsACaller() {
        OrderContract.assertRouteCoverage(
                OrderContract.SPEC_FILE,
                OrderContract.routesOf(CONTROLLERS),
                (method, path) -> OrderContract.anonymous(mvc, method, path));
    }

    @Test
    void ordersAreOwnerScoped() {
        OrderContract.reset(db.jdbc);
        AtomicInteger keys = new AtomicInteger();
        Function<String, String> create =
                caller -> OrderContract.post(mvc, "/orders", caller, "owner-key-" + keys.incrementAndGet(), 0)
                        .id();
        OrderContract.assertOwnerScoped(
                "getOrder", create, (caller, id) -> OrderContract.getAs(mvc, "/orders/" + id, caller, id));
        OrderContract.assertOwnerScoped("listOrders", create, (caller, id) -> {
            var page = OrderContract.getPage(mvc, "/orders", caller, "limit=100");
            return new OrderContract.Probe(page.status(), page.ids().contains(id));
        });
    }

    @Test
    void everyRouteEnforcesItsRoles() {
        OrderContract.assertRoleCoverage(
                OrderContract.SPEC_FILE,
                OrderContract.routesOf(CONTROLLERS),
                (method, path, roles) -> OrderContract.authedAs(mvc, method, path, roles));
    }

    @Test
    void supportOrdersAreRegionScoped() {
        OrderContract.reset(db.jdbc);
        OrderContract.assertRowScoped(
                "supportGetOrder",
                OrderContract.createInRegion(db.jdbc),
                (scopes, id) -> OrderContract.supportProbe(mvc, scopes, id));
    }

    @Test
    void recordPaymentIsDeduplicatedOnPaymentRef() {
        OrderContract.reset(db.jdbc);
        long orderId = db.jdbc
                .sql("INSERT INTO orders (status, owner_id) VALUES ('new', :owner) RETURNING id")
                .param("owner", OrderContract.ALICE)
                .query(Long.class)
                .single();
        OrderContract.assertNaturalKeyDedup(
                "recordPayment", OrderContract.sendPayment(mvc, orderId), OrderContract.storedPayments(db.jdbc));
    }
}
