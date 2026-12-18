package com.example.order.web;

// expect: BE-001
import com.example.order.repository.BadRepository;
import java.util.List;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.client.RestTemplate;

// Breaks backend rules on purpose. `// expect: XXX` applies to the next line.
@RestController
public class BadController {
    private static final Logger LOG = LoggerFactory.getLogger(BadController.class);
    private final BadRepository repo;

    public BadController(BadRepository repo) {
        this.repo = repo;
    }

    @GetMapping("/login")
    public ResponseEntity<String> login(@RequestParam String user, @RequestParam String password) {
        // expect: BE-004
        LOG.info("login attempt user={} password={}", user, password);
        try {
            // expect: BE-003
            String body = new RestTemplate().getForObject("https://auth.example.com", String.class);
            return ResponseEntity.ok(body);
        } catch (RuntimeException e) {
            // expect: BE-005
            return ResponseEntity.internalServerError().body(e.getMessage());
        }
    }

    @GetMapping("/orders")
    public List<Long> byStatus(@RequestParam String status) {
        return repo.byStatus(status);
    }
}
