package com.example.region.web;

import com.example.region.service.RegionService;
import com.example.region.service.RegionService.InvalidRegionException;
import com.example.region.service.RegionService.RegionConflictException;
import com.example.region.service.RegionService.RegionNotFoundException;
import com.example.region.web.RegionController.ErrorBody;
import com.example.web.CallerInterceptor.RequiresRole;
import java.util.HashMap;
import java.util.Map;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

/** Top-level regions: only a region-root-admin creates them, since no region admin covers them. */
@RestController
@RequiresRole(RootRegionController.ROLE_REGION_ROOT_ADMIN)
public class RootRegionController {
    public static final String ROLE_REGION_ROOT_ADMIN = "region-root-admin";

    private final RegionService regions;

    public RootRegionController(RegionService regions) {
        this.regions = regions;
    }

    /** 201 created, 200 already a top-level region (BE-023), 409 if it exists under a parent (BE-021). */
    @PutMapping("/admin/root-regions/{code}")
    public ResponseEntity<Map<String, String>> put(@PathVariable("code") String code) {
        boolean created = regions.putRoot(code);
        Map<String, String> body = new HashMap<>();
        body.put("code", code);
        body.put("parent", null);
        return ResponseEntity.status(created ? HttpStatus.CREATED : HttpStatus.OK)
                .body(body);
    }

    /** 204, then 404 on a repeat (BE-023); 404 for a sub-region, 409 while it has sub-regions or orders (BE-021). */
    @DeleteMapping("/admin/root-regions/{code}")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void delete(@PathVariable("code") String code) {
        regions.deleteRoot(code);
    }

    @ExceptionHandler(RegionNotFoundException.class)
    @ResponseStatus(HttpStatus.NOT_FOUND)
    public ErrorBody notFound() {
        return new ErrorBody("not a top-level region");
    }

    @ExceptionHandler(InvalidRegionException.class)
    @ResponseStatus(HttpStatus.BAD_REQUEST)
    public ErrorBody invalid() {
        return new ErrorBody("invalid region code");
    }

    @ExceptionHandler(RegionConflictException.class)
    @ResponseStatus(HttpStatus.CONFLICT)
    public ErrorBody conflict() {
        return new ErrorBody("the region exists under a parent, or still has sub-regions or orders");
    }
}
