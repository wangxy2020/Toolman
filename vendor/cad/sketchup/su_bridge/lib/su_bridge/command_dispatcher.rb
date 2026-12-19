# frozen_string_literal: true

require "fileutils"
require "securerandom"
require "set"
require "su_bridge/entity_manager"

module SuBridge
  # Routes JSON-RPC requests to appropriate Ruby API handlers.
  class CommandDispatcher
    # Operations that modify entity geometry and should trigger sync
    ENTITY_MODIFYING_OPERATIONS = Set.new(%w[
      create_face create_line push_pull create_box create_wall create_group
      create_wall_with_openings
      create_door create_window create_stairs boolean_operation
      move_entity rotate_entity scale_entity copy_entity move_into_group
      delete_entity rename_entity explode_group set_layer
      save_selected_component
    ]).freeze

    TRANSACTIONAL_OPERATIONS = Set.new(%w[
      create_face create_line push_pull create_box create_wall create_group
      create_wall_with_openings
      create_door create_window create_stairs boolean_operation
      delete_entity set_material apply_material apply_style
      move_entity rotate_entity scale_entity copy_entity move_into_group
      place_component place_lighting save_selected_component
      rename_entity explode_group set_layer
    ]).freeze

    OPERATION_HANDLERS = {
      "create_face" => :handle_create_face,
      "create_line" => :handle_create_line,
      "push_pull" => :handle_push_pull,
      "create_box" => :handle_create_box,
      "create_wall" => :handle_create_wall,
      "create_wall_with_openings" => :handle_create_wall_with_openings,
      "create_group" => :handle_create_group,
      "create_door" => :handle_create_door,
      "create_window" => :handle_create_window,
      "create_stairs" => :handle_create_stairs,
      "boolean_operation" => :handle_boolean_operation,
      "delete_entity" => :handle_delete_entity,
      "rename_entity" => :handle_rename_entity,
      "explode_group" => :handle_explode_group,
      "set_layer" => :handle_set_layer,
      "set_material" => :handle_set_material,
      "apply_material" => :handle_apply_material,
      "apply_style" => :handle_apply_style,
      "query_entities" => :handle_query_entities,
      "resolve_entities" => :handle_resolve_entities,
      "measure_clearance" => :handle_measure_clearance,
      "query_model_info" => :handle_query_model_info,
      "get_bridge_info" => :handle_get_bridge_info,
      "get_scene_info" => :handle_get_scene_info,
      "get_selection_info" => :handle_get_selection_info,
      "save_model" => :handle_save_model,
      "save_selected_component" => :handle_save_selected_component,
      "move_entity" => :handle_move_entity,
      "rotate_entity" => :handle_rotate_entity,
      "scale_entity" => :handle_scale_entity,
      "copy_entity" => :handle_copy_entity,
      "move_into_group" => :handle_move_into_group,
      "place_component" => :handle_place_component,
      "place_lighting" => :handle_place_lighting,
      "set_camera_view" => :handle_set_camera_view,
      "capture_design" => :handle_capture_design,
      "cleanup_model" => :handle_cleanup_model,
      "export_gltf" => :handle_export_gltf,
      "export_ifc" => :handle_export_ifc,
    }.freeze

    # Public dispatch for JSON-RPC requests
    def dispatch(request)
      method = request.dig("method")
      params = request.dig("params") || {}
      id = request["id"]

      case method
      when "execute_operation"
        dispatch_operation(
          params["operation_id"] || "op_#{SecureRandom.hex(4)}",
          params["operation_type"],
          params["payload"] || {},
          params.fetch("rollback_on_failure", true)
        )
      when "execute_operations"
        dispatch_operations_batch(params)
      else
        SuBridge::JsonRpcHandler.error_response(
          -32000,
          "Unknown method: #{method}",
          id
        )
      end
    end

    # Public dispatch for operation with individual parameters
    def dispatch_operation(
      operation_id,
      operation_type,
      payload,
      rollback_on_failure = true,
      skip_transaction: false,
      skip_sync: false
    )
      start_time = Process.clock_gettime(Process::CLOCK_MONOTONIC)

      handler = OPERATION_HANDLERS[operation_type]
      unless handler
        return SuBridge::JsonRpcHandler.error_response(
          -32000,
          "Unknown operation_type: #{operation_type}",
          nil,
          { operation_id: operation_id }
        )
      end

      use_transaction = !skip_transaction && TRANSACTIONAL_OPERATIONS.include?(operation_type)
      result = if use_transaction
        UndoManager.with_transaction(
          name: operation_type,
          rollback_on_failure: rollback_on_failure
        ) do
          send(handler, payload)
        end
      else
        send(handler, payload)
      end

      elapsed_ms = ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - start_time) * 1000).round

      # Trigger design model sync for entity-modifying operations
      sync_design_model(operation_type, result[:entity_ids] || []) unless skip_sync

      # Merge handler result with standard fields
      {
        operation_id: operation_id,
        status: "success",
        entity_ids: result[:entity_ids] || [],
        spatial_delta: result[:spatial_delta] || {},
        model_revision: result[:model_revision] || 1,
        elapsed_ms: elapsed_ms,
      }.merge(result.reject { |k| [:entity_ids, :spatial_delta, :model_revision, :elapsed_ms].include?(k) })
    rescue => e
      rollback_status = rollback_on_failure ? "completed" : "skipped"
      elapsed_ms = ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - start_time) * 1000).round

      SuBridge::JsonRpcHandler.error_response(
        error_code_for(e),
        e.message,
        nil,
        {
          operation_id: operation_id,
          rollback_status: rollback_status,
          model_revision: 1,
          elapsed_ms: elapsed_ms,
        }
      )
    end

    # Run many operations in one SketchUp undo + one design_model sync.
    def dispatch_operations_batch(params)
      operations = params["operations"]
      unless operations.is_a?(Array) && !operations.empty?
        return SuBridge::JsonRpcHandler.error_response(
          -32001,
          "operations must be a non-empty array",
          nil
        )
      end

      rollback_on_failure = params.fetch("rollback_on_failure", true)
      stop_on_error = params.fetch("stop_on_error", true)
      sync_once = params.fetch("sync_once", true)
      start_time = Process.clock_gettime(Process::CLOCK_MONOTONIC)

      results = []
      all_entity_ids = []
      last_modifying_type = nil

      UndoManager.with_transaction(
        name: "Batch Operations (#{operations.length})",
        rollback_on_failure: rollback_on_failure
      ) do
        operations.each_with_index do |operation, index|
          operation_id = operation["operation_id"] || "batch_#{index}_#{SecureRandom.hex(3)}"
          operation_type = operation["operation_type"]
          payload = operation["payload"] || {}

          result = dispatch_operation(
            operation_id,
            operation_type,
            payload,
            false,
            skip_transaction: true,
            skip_sync: true
          )

          if result.is_a?(Hash) && (result.key?("error") || result["jsonrpc"] == "2.0" && result.key?("error"))
            results << {
              index: index,
              operation_id: operation_id,
              operation_type: operation_type,
              ok: false,
              response: result,
            }
            if stop_on_error
              message = result.dig("error", "message") || "batch operation failed"
              raise ::SuBridge::UndoManager::ValidationError, message
            end
            next
          end

          entity_ids = result[:entity_ids] || result["entity_ids"] || []
          all_entity_ids.concat(Array(entity_ids))
          if ENTITY_MODIFYING_OPERATIONS.include?(operation_type)
            last_modifying_type = operation_type
          end

          results << {
            index: index,
            operation_id: operation_id,
            operation_type: operation_type,
            ok: true,
            result: result,
          }
        end
      end

      if sync_once && last_modifying_type
        # The model edits are already committed; a sync problem is logged, not
        # reported as a failed batch (which would hide edits that did happen).
        begin
          sync = SuBridge.design_sync
          sync.sync_to_file! if sync
        rescue => sync_error
          puts "[SuBridge] Batch design sync failed: #{sync_error.message}"
        end
      end

      elapsed_ms = ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - start_time) * 1000).round
      {
        status: results.all? { |row| row[:ok] } ? "success" : "failed",
        executed_count: results.length,
        requested_count: operations.length,
        entity_ids: all_entity_ids,
        results: results,
        elapsed_ms: elapsed_ms,
      }
    rescue => e
      elapsed_ms = ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - start_time) * 1000).round
      SuBridge::JsonRpcHandler.error_response(
        error_code_for(e),
        e.message,
        nil,
        {
          rollback_status: rollback_on_failure ? "completed" : "skipped",
          executed_count: results&.length || 0,
          requested_count: operations.is_a?(Array) ? operations.length : 0,
          elapsed_ms: elapsed_ms,
        }
      )
    end

    private

    # Trigger design model sync after entity-modifying operations
    # @param operation_type [String] The operation type (e.g., "create_wall")
    # @param entity_ids [Array<String>] Entity IDs that were modified
    def sync_design_model(operation_type, entity_ids = [])
      return unless ENTITY_MODIFYING_OPERATIONS.include?(operation_type)

      sync = SuBridge.design_sync
      return unless sync

      case operation_type
      when "delete_entity"
        entity_ids.each do |eid|
          # Extract numeric ID from entity ID string
          numeric_id = eid.to_s.gsub("entity_", "").to_i
          sync.remove_entity(numeric_id) if numeric_id > 0
        end
      when "move_entity", "rotate_entity", "scale_entity"
        # For transform operations, we need to update the entity positions
        # The EntityObserver will handle this via onEntityChange
        # But we can also do an immediate sync for reliability
        entity_ids.each do |eid|
          numeric_id = eid.to_s.gsub("entity_", "").to_i
          entity = find_entity_by_id(numeric_id) if numeric_id > 0
          if entity.respond_to?(:transformation)
            trans = entity.transformation
            position = trans ? trans.origin.to_a : [0, 0, 0]
            # Convert from inches to mm
            position_mm = position.map { |v| (v * 25.4).round(2) }
            sync.update_entity_position(numeric_id, position_mm)
          end
        end
      else
        # Debounce full-model JSON writes — create_* bursts used to rewrite on every op.
        if sync.respond_to?(:schedule_sync!)
          sync.schedule_sync!
        else
          sync.sync_to_file!
        end
      end
    rescue => e
      puts "[SuBridge] Sync failed: #{e.message}"
    end

    # Find entity by numeric ID
    # @param entity_id [Integer] Numeric entity ID
    # @return [Sketchup::Entity, nil] The entity or nil if not found
    def find_entity_by_id(entity_id)
      model = sketchup.active_model
      return nil unless model

      model.entities.find { |e| e.entityID == entity_id }
    end

    # Get Sketchup reference dynamically to avoid constant resolution issues
    def sketchup
      ::Object.const_get('Sketchup')
    end

    def error_code_for(exception)
      if exception.is_a?(SuBridge::UndoManager::ValidationError)
        -32001
      elsif exception.is_a?(SuBridge::UndoManager::EntityNotFoundError)
        -32004
      elsif exception.is_a?(SuBridge::UndoManager::PermissionError)
        -32005
      elsif exception.is_a?(SuBridge::UndoManager::RollbackError)
        -32002
      else
        -32000
      end
    end

    def handle_create_face(payload)
      vertices = payload["vertices"]
      raise ::SuBridge::UndoManager::ValidationError, "vertices required" unless vertices

      face = SuBridge::Entities::FaceBuilder.create_from_vertices(vertices, payload)
      {
        entity_ids: [face.entityID.to_s],
        spatial_delta: SuBridge::Entities::FaceBuilder.spatial_delta(face),
        model_revision: 1,
        elapsed_ms: 0,
      }
    end

    def handle_create_line(payload)
      points = payload["points"] || payload["vertices"]
      raise ::SuBridge::UndoManager::ValidationError, "points required" unless points

      drawn = SuBridge::Entities::FaceBuilder.create_line(points, payload)
      group = drawn[:group]
      {
        entity_ids: [group.entityID.to_s],
        spatial_delta: SuBridge::Entities::FaceBuilder.spatial_delta(group),
        model_revision: 1,
        elapsed_ms: 0,
      }
    end

    def handle_push_pull(payload)
      entity_ids = payload["entity_ids"]
      entity_ids = [payload["entity_id"]] if (!entity_ids || entity_ids.empty?) && payload["entity_id"]
      distance = payload["distance"]
      raise ::SuBridge::UndoManager::ValidationError, "entity_ids required" unless entity_ids && !entity_ids.empty?
      raise ::SuBridge::UndoManager::ValidationError, "distance required" unless distance

      entity_id = entity_ids.first.to_s
      entity = SuBridge::EntityManager.model_entities.find { |item| item.entityID.to_s == entity_id }
      raise ::SuBridge::UndoManager::ValidationError, "entity not found" unless entity

      face = SuBridge::Entities::FaceBuilder.push_pull(entity, distance)
      host = entity.respond_to?(:bounds) ? entity : face
      {
        entity_ids: [entity.entityID.to_s],
        spatial_delta: SuBridge::Entities::FaceBuilder.spatial_delta(host),
        model_revision: 1,
        elapsed_ms: 0,
      }
    end

    def handle_create_box(payload)
      corner = payload["corner"]
      width = payload["width"]
      depth = payload["depth"]
      height = payload["height"]

      raise ::SuBridge::UndoManager::ValidationError, "corner required" unless corner
      raise ::SuBridge::UndoManager::ValidationError, "width required" unless width
      raise ::SuBridge::UndoManager::ValidationError, "depth required" unless depth
      raise ::SuBridge::UndoManager::ValidationError, "height required" unless height

      box = SuBridge::Entities::FaceBuilder.create_box(corner, width, depth, height, payload)
      box = place_inside(box, payload["parent_id"])
      {
        entity_ids: [box.entityID.to_s],
        parent: SuBridge::Entities::GroupBuilder.parent_label(box.parent),
        spatial_delta: SuBridge::Entities::FaceBuilder.spatial_delta(box),
        model_revision: 1,
        elapsed_ms: 0,
      }
    end

    def handle_create_wall(payload)
      start = payload["start"]
      end_point = payload["end"]
      height = payload["height"]
      thickness = payload["thickness"]
      alignment = payload.fetch("alignment", "center")

      raise ::SuBridge::UndoManager::ValidationError, "start required" unless start
      raise ::SuBridge::UndoManager::ValidationError, "end required" unless end_point
      raise ::SuBridge::UndoManager::ValidationError, "height required" unless height
      raise ::SuBridge::UndoManager::ValidationError, "thickness required" unless thickness

      idempotent = resolve_wall_idempotency(payload)
      return idempotent if idempotent

      wall = SuBridge::Entities::WallBuilder.create(
        start: start,
        end_point: end_point,
        height: height,
        thickness: thickness,
        alignment: alignment,
        options: payload
      )

      {
        entity_ids: [wall.entityID.to_s],
        spatial_delta: SuBridge::Entities::WallBuilder.spatial_delta(wall),
        model_revision: 1,
        elapsed_ms: 0,
        idempotent_action: @last_wall_idempotent_action || "created",
      }
    end

    def handle_create_wall_with_openings(payload)
      start = payload["start"]
      end_point = payload["end"]
      height = payload["height"]
      thickness = payload["thickness"]
      alignment = payload.fetch("alignment", "center")
      openings = payload["openings"]

      raise ::SuBridge::UndoManager::ValidationError, "start required" unless start
      raise ::SuBridge::UndoManager::ValidationError, "end required" unless end_point
      raise ::SuBridge::UndoManager::ValidationError, "height required" unless height
      raise ::SuBridge::UndoManager::ValidationError, "thickness required" unless thickness
      raise ::SuBridge::UndoManager::ValidationError, "openings required" unless openings

      idempotent = resolve_wall_idempotency(payload)
      return idempotent if idempotent

      result = SuBridge::Entities::WallBuilder.create_with_openings(
        start: start,
        end_point: end_point,
        height: height,
        thickness: thickness,
        openings: openings,
        alignment: alignment,
        options: payload
      )
      result = result.merge(idempotent_action: @last_wall_idempotent_action || "created") if result.is_a?(Hash)
      result
    end

    # Same toolman_wall_id + geometry_hash → reuse; hash changed → erase then recreate.
    def resolve_wall_idempotency(payload)
      @last_wall_idempotent_action = "created"
      wall_key = payload["toolman_wall_id"] || payload["wall_segment_id"] || payload["wall_id"]
      return nil if wall_key.nil? || wall_key.to_s.empty?

      existing = SuBridge::EntityManager.find_toolman_walls(wall_id: wall_key)
      return nil if existing.empty?

      desired_hash = (payload["toolman_geometry_hash"] || payload["geometry_hash"]).to_s
      matching = existing.select do |entity|
        SuBridge::EntityManager.toolman_attr(entity, "toolman_geometry_hash").to_s == desired_hash &&
          !desired_hash.empty?
      end

      if matching.any? && matching.length == existing.length
        @last_wall_idempotent_action = "skipped"
        group = matching.first
        {
          entity_ids: matching.map { |entity| entity.entityID.to_s },
          spatial_delta: SuBridge::Entities::WallBuilder.spatial_delta(group),
          model_revision: 1,
          elapsed_ms: 0,
          idempotent_action: "skipped",
        }
      else
        existing.each { |entity| SuBridge::EntityManager.delete([entity.entityID.to_s]) }
        @last_wall_idempotent_action = "updated"
        nil
      end
    end

    def handle_get_scene_info(payload)
      model = sketchup.active_model
      bbox = model.bounds

      # Count entities by type
      entity_counts = {
        "faces" => 0,
        "edges" => 0,
        "groups" => 0,
        "components" => 0,
      }

      model.entities.each do |entity|
        case entity
        when sketchup.const_get("Face") then entity_counts["faces"] += 1
        when sketchup.const_get("Edge") then entity_counts["edges"] += 1
        when sketchup.const_get("Group") then entity_counts["groups"] += 1
        when sketchup.const_get("ComponentInstance") then entity_counts["components"] += 1
        end
      end

      # Get layer names
      layers = model.layers.map(&:name)
      materials = model.materials.map do |material|
        info = { name: material.name }
        color = material.respond_to?(:color) ? material.color : nil
        info[:color] = format("#%02X%02X%02X", color.red, color.green, color.blue) if color.respond_to?(:red)
        info[:opacity] = material.alpha.round(2) if material.respond_to?(:alpha)
        info
      end

      {
        entity_ids: [],
        spatial_delta: {},
        model_revision: 1,
        elapsed_ms: 0,
        scene_info: {
          bounding_box: {
            min: [bbox.min.x, bbox.min.y, bbox.min.z],
            max: [bbox.max.x, bbox.max.y, bbox.max.z],
          },
          entity_counts: entity_counts,
          layers: layers,
          materials: materials,
        },
      }
    end

    def handle_get_bridge_info(_payload)
      {
        entity_ids: [],
        spatial_delta: {},
        model_revision: 1,
        elapsed_ms: 0,
        bridge_info: {
          version: SuBridge::VERSION,
          socket_path: SuBridge::SOCKET_PATH,
          supported_operations: OPERATION_HANDLERS.keys.sort,
          entity_modifying_operations: ENTITY_MODIFYING_OPERATIONS.to_a.sort,
        },
      }
    end

    def handle_place_component(payload)
      skp_path = payload["skp_path"]
      position = payload["position"]
      rotation = payload.fetch("rotation", 0.0)
      scale = payload.fetch("scale", 1.0)
      component_id = payload["component_id"]
      instance_id = payload["instance_id"]
      procedural_fallback = payload["procedural_fallback"]
      dimensions = payload["dimensions"]
      layer = payload["layer"]
      name = payload["name"]

      raise ::SuBridge::UndoManager::ValidationError, "skp_path required" unless skp_path
      raise ::SuBridge::UndoManager::ValidationError, "position required" unless position

      # Parsed furniture may omit the SKP and ask for a sized box directly.
      skp_path = skp_path.to_s
      procedural_fallback ||= "box_component" if skp_path.empty?

      result = SuBridge::Entities::ComponentManager.place(
        skp_path: skp_path,
        position: position,
        rotation: rotation,
        scale: scale,
        component_id: component_id,
        instance_id: instance_id,
        procedural_fallback: procedural_fallback,
        dimensions: dimensions,
        layer: layer,
        name: name
      )

      if payload["parent_id"]
        placed = find_entities_by_ids([result[:entity_id].to_s], include_components: true).first
        moved = place_inside(placed, payload["parent_id"])
        result = result.merge(entity_id: moved.entityID.to_s, spatial_delta: nil)
      end

      spatial_delta = result[:spatial_delta]
      unless spatial_delta
        entity = find_entities_by_ids([result[:entity_id].to_s], include_components: true).first
        spatial_delta = SuBridge::Entities::ComponentManager.spatial_delta(entity)
      end

      {
        entity_ids: [result[:entity_id]],
        spatial_delta: spatial_delta,
        model_revision: 1,
        elapsed_ms: 0,
        placement_info: {
          definition_name: result[:definition_name],
          parent: payload["parent_id"] ? SuBridge::Entities::GroupBuilder.parent_label(entity_parent(result[:entity_id])) : nil,
          component_id: component_id,
          instance_id: instance_id,
          fallback_used: result[:fallback_used] || false,
          fallback_reason: result[:fallback_reason],
          bounds: result[:bounds],
        },
      }
    end

    def handle_apply_material(payload)
      entity_ids = payload["entity_ids"]
      material_id = payload["material_id"]
      color = payload["color"]
      texture_scale = payload["texture_scale"]

      raise ::SuBridge::UndoManager::ValidationError, "entity_ids required" unless entity_ids

      result = SuBridge::Entities::MaterialApplier.apply(
        entity_ids,
        material_id: material_id,
        color: color,
        texture_scale: texture_scale,
        all_instances: payload["all_instances"] == true,
        opacity: payload["opacity"],
        nested: payload["nested"] || "keep"
      )

      {
        entity_ids: result[:applied_ids],
        spatial_delta: {},
        model_revision: 1,
        elapsed_ms: 0,
        material_info: result,
      }
    end

    def handle_apply_style(payload)
      style_name = payload["style_name"]
      entity_ids = payload["entity_ids"]

      raise ::SuBridge::UndoManager::ValidationError, "style_name required" unless style_name

      result = SuBridge::Entities::MaterialApplier.apply_style(
        style_name,
        entity_ids: entity_ids
      )

      {
        entity_ids: entity_ids || [],
        spatial_delta: {},
        model_revision: 1,
        elapsed_ms: 0,
        style_info: {
          style_name: style_name,
          applied_count: result.length,
          applications: result,
        },
      }
    rescue SuBridge::Entities::MaterialApplier::ValidationError => e
      raise ::SuBridge::UndoManager::ValidationError, e.message
    end

    def handle_place_lighting(payload)
      lighting_type = payload["lighting_type"]
      position = payload["position"]
      ceiling_height = payload["ceiling_height"]
      mount_height = payload["mount_height"]

      raise ::SuBridge::UndoManager::ValidationError, "lighting_type required" unless lighting_type
      raise ::SuBridge::UndoManager::ValidationError, "position required" unless position

      raise ::SuBridge::UndoManager::ValidationError, "ceiling_height required" if lighting_type == "spotlight" && ceiling_height.nil?
      final_position = case lighting_type
                       when "spotlight"
                         [position[0], position[1], ceiling_height]
                       when "chandelier"
                         [position[0], position[1], mount_height || 2000]
                       when "floor_lamp"
                         [position[0], position[1], 0]
                       else
                         position
                       end

      dimensions = payload["dimensions"] || lighting_fallback_dimensions(lighting_type)
      fallback_position = final_position
      if payload.fetch("anchor", ceiling_lighting_type?(lighting_type) ? "ceiling" : "floor") == "ceiling"
        height = dimensions.is_a?(Hash) ? dimensions["height"].to_f : 0
        fallback_position = [final_position[0], final_position[1], final_position[2].to_f - height]
      end

      result = SuBridge::Entities::ComponentManager.place(
        skp_path: "${SKETCHUP_ASSETS}/lighting/#{lighting_type}.skp",
        position: final_position,
        rotation: payload.fetch("rotation", 0),
        scale: payload.fetch("scale", 1),
        component_id: payload["instance_id"] || "lighting_#{lighting_type}",
        instance_id: payload["instance_id"],
        procedural_fallback: payload["procedural_fallback"] || "box_light",
        dimensions: dimensions,
        layer: payload["layer"] || "Lighting",
        name: payload["name"] || payload["instance_id"] || lighting_type,
        fallback_position: fallback_position
      )

      spatial_delta = result[:spatial_delta]
      unless spatial_delta
        entity = sketchup.active_model.entities.find { |e| e.entityID.to_s == result[:entity_id] }
        spatial_delta = SuBridge::Entities::ComponentManager.spatial_delta(entity)
      end

      {
        entity_ids: [result[:entity_id]],
        spatial_delta: spatial_delta,
        model_revision: 1,
        elapsed_ms: 0,
        placement_info: {
          lighting_type: lighting_type,
          final_position: result[:fallback_used] ? fallback_position : final_position,
          fallback_used: result[:fallback_used] || false,
          fallback_reason: result[:fallback_reason],
          definition_name: result[:definition_name],
        },
      }
    end

    def ceiling_lighting_type?(lighting_type)
      %w[spotlight recessed_light ceiling_light ceiling_light_basic chandelier].include?(lighting_type.to_s)
    end

    def lighting_fallback_dimensions(lighting_type)
      presets = {
        "spotlight" => { "width" => 150, "depth" => 150, "height" => 100 },
        "recessed_light" => { "width" => 150, "depth" => 150, "height" => 80 },
        "ceiling_light" => { "width" => 300, "depth" => 300, "height" => 80 },
        "ceiling_light_basic" => { "width" => 300, "depth" => 300, "height" => 80 },
        "chandelier" => { "width" => 800, "depth" => 800, "height" => 600 },
        "floor_lamp" => { "width" => 400, "depth" => 400, "height" => 1700 },
        "table_lamp" => { "width" => 300, "depth" => 300, "height" => 450 },
      }
      presets[lighting_type.to_s] || { "width" => 300, "depth" => 300, "height" => 80 }
    end

    def handle_set_camera_view(payload)
      view_preset = payload["view_preset"]
      eye = payload["eye"]
      target = payload["target"]
      up = payload["up"]

      view = sketchup.active_model.active_view

      case view_preset
      when "top", "floor_plan_top"
        set_top_camera(view)
      when "panoramic"
        set_bounds_camera(view, [-1, -1])
      when "living_room_birdseye"
        set_bounds_camera(view, [0, -1])
      when "master_bedroom"
        set_bounds_camera(view, [1, 1])
      when "dining_area"
        set_bounds_camera(view, [-1, 0])
      when "front_entrance"
        set_bounds_camera(view, [-1, -1])
      else
        if eye && target
          set_camera_position(view, eye, target, up || [0, 0, 1])
        else
          raise ::SuBridge::UndoManager::ValidationError, "Invalid camera parameters"
        end
      end

      {
        entity_ids: [],
        spatial_delta: {},
        model_revision: 1,
        elapsed_ms: 0,
        view_info: { preset: view_preset, camera_eye: view.camera.eye.to_a, camera_target: view.camera.target.to_a },
      }
    end

    def set_camera_position(view, eye, target, up)
      view.camera.set(Geom::Point3d.new(*eye), Geom::Point3d.new(*target), Geom::Vector3d.new(*up))
    end

    def set_bounds_camera(view, direction)
      bounds = sketchup.active_model.bounds
      min = bounds.min
      max = bounds.max
      center = [
        (min.x + max.x) / 2.0,
        (min.y + max.y) / 2.0,
        (min.z + max.z) / 2.0,
      ]
      span = [
        (max.x - min.x).abs,
        (max.y - min.y).abs,
        (max.z - min.z).abs,
      ].max
      direction_length = Math.sqrt(direction[0] * direction[0] + direction[1] * direction[1])
      direction_length = 1.0 if direction_length <= 0.0
      unit_direction = [direction[0] / direction_length, direction[1] / direction_length]
      distance = [span * 1.4, 500.0].max
      height = [span * 0.9, 300.0].max
      eye = [
        center[0] + unit_direction[0] * distance,
        center[1] + unit_direction[1] * distance,
        max.z + height,
      ]

      set_camera_position(view, eye, center, [0, 0, 1])
      view.camera.perspective = true if view.camera.respond_to?(:perspective=)
      view.zoom_extents if view.respond_to?(:zoom_extents)
    end

    def set_top_camera(view)
      bounds = sketchup.active_model.bounds
      min = bounds.min
      max = bounds.max
      center = [
        (min.x + max.x) / 2.0,
        (min.y + max.y) / 2.0,
        (min.z + max.z) / 2.0,
      ]
      span = [
        (max.x - min.x).abs,
        (max.y - min.y).abs,
        (max.z - min.z).abs,
      ].max
      eye_z = max.z + [span * 1.5, 1000.0].max
      set_camera_position(view, [center[0], center[1], eye_z], [center[0], center[1], 0], [0, 1, 0])
      view.camera.perspective = false if view.camera.respond_to?(:perspective=)
      view.zoom_extents if view.respond_to?(:zoom_extents)
    end

    def handle_capture_design(payload)
      output_path = payload["output_path"]
      view_preset = payload["view_preset"]
      width = payload.fetch("width", 1920)
      height = payload.fetch("height", 1080)

      raise ::SuBridge::UndoManager::ValidationError, "output_path required" unless output_path

      view = sketchup.active_model.active_view

      if view_preset
        handle_set_camera_view({ "view_preset" => view_preset })
      end

      view.write_image(filename: output_path, width: width, height: height, antialias: true, compression: 0.8, transparent: false)

      {
        entity_ids: [],
        spatial_delta: {},
        model_revision: 1,
        elapsed_ms: 0,
        capture_info: { output_path: output_path, width: width, height: height, view_preset: view_preset },
      }
    rescue => e
      raise ::SuBridge::UndoManager::ValidationError, "Capture failed: #{e.message}"
    end

    def handle_boolean_operation(payload)
      target_id = payload["target_id"].to_s.gsub("entity_", "")
      tool_id = payload["tool_id"].to_s.gsub("entity_", "")
      operation = payload["operation"].to_s
      raise ::SuBridge::UndoManager::ValidationError, "target_id and tool_id required" if target_id.empty? || tool_id.empty?
      raise ::SuBridge::UndoManager::ValidationError, "operation must be union, difference, or intersection" unless %w[union difference intersection].include?(operation)

      target, tool = find_entities_by_ids([target_id, tool_id], include_components: true)
      raise ::SuBridge::UndoManager::ValidationError, "boolean operands must be groups or component instances" unless [target, tool].all? { |entity| entity.respond_to?(:manifold?) }

      result =
        case operation
        when "union"
          target.union(tool)
        when "difference"
          # SketchUp subtract is reversed: tool.subtract(target) means target minus tool.
          tool.subtract(target)
        else
          target.intersect(tool)
        end
      raise ::SuBridge::UndoManager::ValidationError, "boolean operation failed" unless result

      bounds = result.bounds
      {
        entity_ids: [result.entityID.to_s],
        spatial_delta: {
          min: [bounds.min.x, bounds.min.y, bounds.min.z].map { |value| (value * 25.4).round(2) },
          max: [bounds.max.x, bounds.max.y, bounds.max.z].map { |value| (value * 25.4).round(2) },
        },
        model_revision: 1,
        elapsed_ms: 0,
      }
    end

    def handle_cleanup_model(payload)
      layer_names = payload["layer_names"]
      tag = payload["tag"]
      all_entities = payload["all_entities"] == true
      toolman_generated = payload["toolman_generated"] == true
      generation_id = payload["generation_id"]
      keep_generation_id = payload["keep_generation_id"]

      deleted_ids = []
      deleted_count = 0
      layers_cleaned = []
      toolman_flag = false

      # Generation rollback: only that generation's Toolman walls.
      if generation_id || keep_generation_id
        result = SuBridge::EntityManager.cleanup_toolman_walls(
          generation_id: generation_id,
          keep_generation_id: keep_generation_id
        )
        deleted_ids.concat(result[:deleted_ids] || [])
        deleted_count += result[:deleted_count].to_i
        toolman_flag = true
      elsif toolman_generated
        result = SuBridge::EntityManager.cleanup_toolman_walls(
          generation_id: nil,
          keep_generation_id: nil
        )
        deleted_ids.concat(result[:deleted_ids] || [])
        deleted_count += result[:deleted_count].to_i
        toolman_flag = true
        # Also wipe managed AI layers so legacy walls without Toolman attrs
        # cannot remain as same-named Outliner duplicates on the next replay.
        if layer_names.is_a?(Array) && !layer_names.empty?
          layer_result = SuBridge::EntityManager.delete_all(
            layer_names: layer_names,
            all_entities: false
          )
          deleted_ids.concat(layer_result[:deleted_ids] || [])
          deleted_count += layer_result[:deleted_count].to_i
          layers_cleaned = layer_result[:layers_cleaned] || layer_names
        end
      elsif tag
        result = SuBridge::EntityManager.cleanup_by_tag(tag)
        deleted_ids.concat(result[:deleted_ids] || [])
        deleted_count += result[:deleted_count].to_i
      else
        result = SuBridge::EntityManager.delete_all(
          layer_names: layer_names,
          all_entities: all_entities
        )
        deleted_ids.concat(result[:deleted_ids] || [])
        deleted_count += result[:deleted_count].to_i
        layers_cleaned = result[:layers_cleaned] || []
      end

      {
        entity_ids: deleted_ids.uniq,
        spatial_delta: {},
        model_revision: 1,
        elapsed_ms: 0,
        cleanup_info: {
          deleted_count: deleted_count,
          layers_cleaned: layers_cleaned,
          tag: tag,
          all_entities: all_entities,
          toolman_generated: toolman_flag,
          generation_id: generation_id,
          keep_generation_id: keep_generation_id,
        },
      }
    end

    def handle_create_group(payload)
      entity_ids = payload["entity_ids"]
      raise ::SuBridge::UndoManager::ValidationError, "entity_ids required" unless entity_ids

      members = find_entities_by_ids(entity_ids.map(&:to_s))
      group, parent = SuBridge::Entities::GroupBuilder.create(members, payload["name"])
      {
        entity_ids: [group.entityID.to_s],
        name: group.name.to_s,
        member_count: group.entities.length,
        parent: SuBridge::Entities::GroupBuilder.parent_label(group.parent),
        members_from: SuBridge::Entities::GroupBuilder.parent_label(parent),
        spatial_delta: {},
        model_revision: 1,
        elapsed_ms: 0,
      }
    end

    def handle_rename_entity(payload)
      entity_id = payload["entity_id"] || (payload["entity_ids"].is_a?(Array) && payload["entity_ids"].first)
      name = payload["name"].to_s.strip
      rename_definition = payload.fetch("rename_definition", false)

      raise ::SuBridge::UndoManager::ValidationError, "entity_id required" unless entity_id
      raise ::SuBridge::UndoManager::ValidationError, "name required" if name.empty?

      entity = find_entities_by_ids([entity_id.to_s]).first
      if entity.respond_to?(:name=)
        entity.name = name
      end
      if rename_definition && entity.respond_to?(:definition) && entity.definition
        definition = entity.definition
        # Only fill empty/#N definitions — avoid clobbering shared named defs.
        current = definition.name.to_s
        if current.empty? || (current.start_with?("#") && current[1..]&.match?(/\A\d+\z/))
          definition.name = name if definition.respond_to?(:name=)
        end
      end

      {
        entity_ids: [entity.entityID.to_s],
        spatial_delta: {},
        model_revision: 1,
        elapsed_ms: 0,
        name: name,
      }
    end

    def handle_explode_group(payload)
      entity_ids = payload["entity_ids"]
      raise ::SuBridge::UndoManager::ValidationError, "entity_ids required" unless entity_ids

      group_class = sketchup.const_get("Group")
      entities = find_entities_by_ids(entity_ids.map(&:to_s))
      released = []
      entities.each do |entity|
        next unless entity.is_a?(group_class)
        result = entity.explode
        Array(result).each do |child|
          next unless child.respond_to?(:entityID)
          released << child.entityID.to_s
        end
      end

      {
        entity_ids: released,
        spatial_delta: {},
        model_revision: 1,
        elapsed_ms: 0,
      }
    end

    def handle_create_door(payload)
      wall_id = payload["wall_id"]
      position_x = payload["position_x"]
      position_y = payload.fetch("position_y", 0)
      width = payload.fetch("width", 900)
      height = payload["height"]
      swing_direction = payload.fetch("swing_direction", "left")

      raise ::SuBridge::UndoManager::ValidationError, "wall_id required" unless wall_id
      raise ::SuBridge::UndoManager::ValidationError, "position_x required" unless position_x
      raise ::SuBridge::UndoManager::ValidationError, "height required" unless height

      result = SuBridge::Entities::DoorBuilder.create(
        wall_id: wall_id,
        position_x: position_x,
        position_y: position_y,
        width: width,
        height: height,
        swing_direction: swing_direction
      )

      {
        entity_ids: result[:entity_ids],
        spatial_delta: result[:spatial_delta],
        model_revision: 1,
        elapsed_ms: 0,
      }
    end

    def handle_create_window(payload)
      wall_id = payload["wall_id"]
      position_x = payload["position_x"]
      position_y = payload.fetch("position_y", 0)
      width = payload.fetch("width", 1200)
      height = payload["height"]
      sill_height = payload["sill_height"]

      raise ::SuBridge::UndoManager::ValidationError, "wall_id required" unless wall_id
      raise ::SuBridge::UndoManager::ValidationError, "position_x required" unless position_x
      raise ::SuBridge::UndoManager::ValidationError, "height required" unless height
      raise ::SuBridge::UndoManager::ValidationError, "sill_height required" unless sill_height

      result = SuBridge::Entities::WindowBuilder.create(
        wall_id: wall_id,
        position_x: position_x,
        position_y: position_y,
        width: width,
        height: height,
        sill_height: sill_height
      )

      {
        entity_ids: result[:entity_ids],
        spatial_delta: result[:spatial_delta],
        model_revision: 1,
        elapsed_ms: 0,
      }
    end

    def handle_create_stairs(payload)
      start_x = payload["start_x"]
      start_y = payload["start_y"]
      start_z = payload["start_z"]
      end_x = payload["end_x"]
      end_y = payload["end_y"]
      end_z = payload["end_z"]
      width = payload.fetch("width", 1000)
      num_steps = payload["num_steps"]

      raise ::SuBridge::UndoManager::ValidationError, "start_x required" unless start_x
      raise ::SuBridge::UndoManager::ValidationError, "start_y required" unless start_y
      raise ::SuBridge::UndoManager::ValidationError, "start_z required" unless start_z
      raise ::SuBridge::UndoManager::ValidationError, "end_x required" unless end_x
      raise ::SuBridge::UndoManager::ValidationError, "end_y required" unless end_y
      raise ::SuBridge::UndoManager::ValidationError, "end_z required" unless end_z

      result = SuBridge::Entities::StairsBuilder.create(
        start_x: start_x,
        start_y: start_y,
        start_z: start_z,
        end_x: end_x,
        end_y: end_y,
        end_z: end_z,
        width: width,
        num_steps: num_steps
      )

      {
        entity_ids: result[:entity_ids],
        spatial_delta: result[:spatial_delta],
        model_revision: 1,
        elapsed_ms: 0,
        stairs_info: result[:stairs_info],
      }
    end

    def handle_delete_entity(payload)
      entity_ids = payload["entity_ids"]
      raise ::SuBridge::UndoManager::ValidationError, "entity_ids required" unless entity_ids

      deleted = SuBridge::EntityManager.delete(entity_ids.map(&:to_s))
      not_deleted = entity_ids.map(&:to_s) - deleted
      if deleted.empty?
        raise ::SuBridge::UndoManager::EntityNotFoundError, "Entities not found: #{not_deleted.join(', ')}"
      end

      # Children of a parent erased in the same call are gone with it and listed here too.
      {
        entity_ids: deleted,
        not_deleted: not_deleted,
        spatial_delta: {},
        model_revision: 1,
        elapsed_ms: 0,
      }
    end

    def handle_set_material(payload)
      entity_ids = payload["entity_ids"]
      material_id = payload["material_id"]

      raise ::SuBridge::UndoManager::ValidationError, "entity_ids required" unless entity_ids
      raise ::SuBridge::UndoManager::ValidationError, "material_id required" unless material_id

      result = SuBridge::Entities::MaterialApplier.apply(
        entity_ids,
        material_id: material_id,
        all_instances: payload["all_instances"] == true
      )
      {
        entity_ids: result[:applied_ids],
        spatial_delta: {},
        model_revision: 1,
        elapsed_ms: 0,
        material_info: result,
      }
    end

    def handle_query_entities(payload)
      entity_type = payload["entity_type"]
      layer = payload["layer"]
      name_contains = payload["name_contains"].to_s.strip
      name_contains_lc = name_contains.downcase
      limit = payload.fetch("limit", 100)
      # organize / Outliner tooling often needs nested group contents, not only top-level.
      recursive = payload.fetch("recursive", false)
      include_components = payload.fetch("include_components", true)
      parent_id = payload["parent_id"]

      results = []
      walk = lambda do |entities|
        entities.each do |entity|
          break if results.length >= limit

          is_group = entity.is_a?(sketchup.const_get("Group"))
          is_component = entity.is_a?(sketchup.const_get("ComponentInstance"))

          # Filter by entity_type (still descend into groups when recursive + looking for components)
          type_match = true
          if entity_type
            type_match = case entity_type.downcase
                         when "face" then entity.is_a?(sketchup.const_get("Face"))
                         when "edge" then entity.is_a?(sketchup.const_get("Edge"))
                         when "group" then is_group
                         when "component" then is_component
                         else false
                         end
          end

          if type_match
            layer_ok = !layer || (entity.layer && entity.layer.name == layer)
            name_ok = name_contains_lc.empty? || entity_name_blob(entity).include?(name_contains_lc)
            results << entity_summary(entity) if layer_ok && name_ok
          end

          if recursive && is_group && entity.respond_to?(:entities)
            walk.call(entity.entities)
          elsif recursive && include_components && is_component && entity.respond_to?(:definition)
            # Enter component definition entities (edit-context style lookup).
            walk.call(entity.definition.entities) if entity.definition.respond_to?(:entities)
          end
        end
      end

      if parent_id
        container = find_entities_by_ids([parent_id.to_s], include_components: true).first
        contents = if container.respond_to?(:definition) && container.definition.respond_to?(:entities)
                     container.definition.entities
                   elsif container.respond_to?(:entities) && !container.is_a?(sketchup.const_get("Face"))
                     container.entities
                   end
        unless contents
          raise ::SuBridge::UndoManager::ValidationError, "parent_id #{parent_id} is not a group or component"
        end
        walk.call(contents)
      else
        walk.call(sketchup.active_model.entities)
      end

      # Calculate overall spatial delta
      if results.any?
        all_mins = results.map { |r| r[:bounding_box][:min] }
        all_maxs = results.map { |r| r[:bounding_box][:max] }

        overall_bbox = {
          min: [
            all_mins.map { |m| m[0] }.min,
            all_mins.map { |m| m[1] }.min,
            all_mins.map { |m| m[2] }.min,
          ],
          max: [
            all_maxs.map { |m| m[0] }.max,
            all_maxs.map { |m| m[1] }.max,
            all_maxs.map { |m| m[2] }.max,
          ],
        }
      else
        overall_bbox = { min: [0, 0, 0], max: [0, 0, 0] }
      end

      {
        entity_ids: results.map { |r| r[:entityID] },
        spatial_delta: { bounding_box: overall_bbox },
        model_revision: 1,
        elapsed_ms: 0,
        entities: results,
      }.merge(open_edit_context_note)
    end

    # With a group open for editing, SketchUp reports that group's contents in world
    # coordinates already, so positions inside it may be off.
    def open_edit_context_note
      path = sketchup.active_model.respond_to?(:active_path) ? sketchup.active_model.active_path : nil
      return {} if path.nil? || path.empty?

      { note: "SketchUp has #{path.map { |item| item.respond_to?(:name) ? item.name : item.entityID }.join(' > ')} open for editing; bounding boxes inside it may be off until it is closed" }
    end

    def handle_get_selection_info(payload)
      limit = payload.fetch("limit", 100)
      model = sketchup.active_model
      selection = model.selection.to_a.first(limit)
      entities = selection.map { |entity| entity_summary(entity) }

      {
        entity_ids: entities.map { |entity| entity[:entityID] },
        spatial_delta: { bounding_box: overall_bounding_box(entities) },
        model_revision: 1,
        elapsed_ms: 0,
        selection_info: {
          selected_count: entities.length,
          entities: entities,
        },
      }
    end

    def handle_save_selected_component(payload)
      output_path = payload["output_path"]
      selection_index = payload.fetch("selection_index", 0).to_i
      entity_id = payload["entity_id"]
      definition_name = payload["definition_name"]

      raise ::SuBridge::UndoManager::ValidationError, "output_path required" unless output_path

      entity = selected_entity(selection_index, entity_id)
      component_instance = component_instance_for_export(entity)
      definition = component_instance.definition
      if definition_name && definition.respond_to?(:name=) && definition.name.to_s.empty?
        definition.name = definition_name
      end

      ::FileUtils.mkdir_p(::File.dirname(output_path))
      saved = definition.save_as(output_path)
      unless saved
        raise ::SuBridge::UndoManager::ValidationError, "Component save failed: #{output_path}"
      end

      summary = entity_summary(component_instance)
      {
        entity_ids: [summary[:entityID]],
        spatial_delta: { bounding_box: summary[:bounding_box] },
        model_revision: 1,
        elapsed_ms: 0,
        asset_info: {
          format: "skp",
          output_path: output_path,
          definition_name: definition.name.to_s,
          source_entity_id: summary[:entityID],
          bytes: ::File.exist?(output_path) ? ::File.size(output_path) : nil,
        },
        selected_entity: summary,
      }
    end

    def handle_save_model(payload)
      output_path = payload["output_path"]
      raise ::SuBridge::UndoManager::ValidationError, "output_path required" unless output_path

      output_path = ::File.expand_path(output_path)
      output_path = "#{output_path}.skp" unless output_path.downcase.end_with?(".skp")

      model = sketchup.active_model
      raise ::SuBridge::UndoManager::ValidationError, "active SketchUp model not available" unless model

      ::FileUtils.mkdir_p(::File.dirname(output_path))
      model_path = model.respond_to?(:path) ? ::File.expand_path(model.path.to_s) : nil
      saved = if model_path && !model_path.empty? && model_path == output_path && model.respond_to?(:save)
                model.save
              elsif model.respond_to?(:save_copy)
                model.save_copy(output_path)
              else
                model.save(output_path)
              end
      raise ::SuBridge::UndoManager::ValidationError, "Model save failed: #{output_path}" unless saved

      {
        entity_ids: [],
        spatial_delta: {},
        model_revision: 1,
        elapsed_ms: 0,
        save_info: {
          format: "skp",
          output_path: output_path,
          bytes: ::File.exist?(output_path) ? ::File.size(output_path) : nil,
        },
      }
    end

    def handle_query_model_info(payload)
      # Delegate to get_scene_info
      handle_get_scene_info(payload)
    end

    # New geometry is built at model level in world coordinates; parent_id moves it into
    # that group or component without moving it in the world.
    def place_inside(entity, parent_id)
      return entity if parent_id.nil? || parent_id.to_s.strip.empty?

      target = find_entities_by_ids([parent_id.to_s], include_components: true).first
      SuBridge::Entities::EditContext.move_into([entity], target).first
    end

    # Bounds of a nested entity are in its parent's frame; report them in world mm,
    # the frame move/rotate/create_box use.
    def world_bounding_box(entity)
      bounds = entity.bounds
      world = begin
        SuBridge::Entities::EditContext.world_of(entity.respond_to?(:parent) ? entity.parent : nil)
      rescue StandardError
        nil
      end
      points = if world && bounds.respond_to?(:corner)
                 (0..7).map { |index| bounds.corner(index).transform(world) }
               else
                 [bounds.min, bounds.max]
               end
      {
        min: [points.map(&:x).min.to_mm, points.map(&:y).min.to_mm, points.map(&:z).min.to_mm],
        max: [points.map(&:x).max.to_mm, points.map(&:y).max.to_mm, points.map(&:z).max.to_mm],
      }
    end

    def entity_parent(entity_id)
      find_entities_by_ids([entity_id.to_s], include_components: true).first.parent
    end

    def entity_summary(entity)
      layer_name = entity.layer&.name || "Unassigned"
      type_str = case entity
                 when sketchup.const_get("Face") then "face"
                 when sketchup.const_get("Edge") then "edge"
                 when sketchup.const_get("Group") then "group"
                 when sketchup.const_get("ComponentInstance") then "component"
                 else "unknown"
                 end

      summary = {
        entityID: entity.entityID.to_s,
        type: type_str,
        layer: layer_name,
        name: entity.respond_to?(:name) ? entity.name.to_s : "",
        bounding_box: world_bounding_box(entity),
      }
      if entity.respond_to?(:material) && entity.material
        summary[:material] = entity.material.name.to_s
        color = entity.material.color
        if color
          summary[:material_color] = format("#%02X%02X%02X", color.red, color.green, color.blue)
        end
        alpha = entity.material.respond_to?(:alpha) ? entity.material.alpha : 1.0
        summary[:material_opacity] = alpha.round(2) if alpha && alpha < 1
      end
      if entity.is_a?(sketchup.const_get("Face")) && entity.respond_to?(:area)
        summary[:area_m2] = (entity.area * 0.00064516).round(3)
      end
      if entity.respond_to?(:definition) && entity.definition
        summary[:definition_name] = entity.definition.name.to_s
      end
      parent = entity.respond_to?(:parent) ? entity.parent : nil
      if parent && !parent.is_a?(sketchup.const_get("Model"))
        summary[:parent] = SuBridge::Entities::GroupBuilder.parent_label(parent)
      end
      attributes = {}
      %w[
        toolman_wall_id
        toolman_opening_id
        toolman_opening_type
        toolman_floor_id
        toolman_ceiling_id
        toolman_space_id
        toolman_source_id
      ].each do |key|
        value = SuBridge::EntityManager.toolman_attr(entity, key)
        next if value.nil? || value.to_s.strip.empty?

        attributes[key] = value.to_s
        summary[key.to_sym] = value.to_s
      end
      summary[:attributes] = attributes unless attributes.empty?
      summary
    end

    def selected_entity(selection_index, entity_id = nil)
      selection = sketchup.active_model.selection.to_a
      if entity_id
        entity = selection.find { |item| item.entityID.to_s == entity_id.to_s }
        raise ::SuBridge::UndoManager::EntityNotFoundError, "Selected entity not found: #{entity_id}" unless entity

        return entity
      end

      entity = selection[selection_index]
      raise ::SuBridge::UndoManager::ValidationError, "No SketchUp entity selected" unless entity

      entity
    end

    def component_instance_for_export(entity)
      if entity.is_a?(sketchup.const_get("ComponentInstance"))
        return entity
      end

      if entity.is_a?(sketchup.const_get("Group")) && entity.respond_to?(:to_component)
        return entity.to_component
      end

      raise ::SuBridge::UndoManager::ValidationError,
        "Selected entity must be a group or component instance"
    end

    def overall_bounding_box(entities)
      return { min: [0, 0, 0], max: [0, 0, 0] } if entities.empty?

      all_mins = entities.map { |entity| entity[:bounding_box][:min] }
      all_maxs = entities.map { |entity| entity[:bounding_box][:max] }
      {
        min: [
          all_mins.map { |point| point[0] }.min,
          all_mins.map { |point| point[1] }.min,
          all_mins.map { |point| point[2] }.min,
        ],
        max: [
          all_maxs.map { |point| point[0] }.max,
          all_maxs.map { |point| point[1] }.max,
          all_maxs.map { |point| point[2] }.max,
        ],
      }
    end

    # Conversion factor: mm to inches (SketchUp internal units)
    MM_TO_INCH = 1.0 / 25.4

    def mm_to_inches(mm)
      mm * MM_TO_INCH
    end

    def find_entities_by_ids(entity_ids, include_components: false)
      wanted = entity_ids.map(&:to_s)
      found_by_id = {}
      walk_top_level_and_groups(sketchup.active_model.entities, include_components: include_components) do |entity|
        id = entity.entityID.to_s
        found_by_id[id] = entity if wanted.include?(id)
      end

      missing = wanted.reject { |eid| found_by_id.key?(eid) }
      raise ::SuBridge::UndoManager::EntityNotFoundError, "Entities not found: #{missing.join(', ')}" unless missing.empty?

      wanted.map { |eid| found_by_id[eid] }
    end

    # Walk top-level entities and nested Group contents.
    # When include_components=true, also walk ComponentInstance definition entities
    # (IDs inside defs are addressable but transforms may need edit context).
    def walk_top_level_and_groups(entities, include_components: false, &block)
      entities.each do |entity|
        block.call(entity)
        if entity.is_a?(sketchup.const_get("Group")) && entity.respond_to?(:entities)
          walk_top_level_and_groups(entity.entities, include_components: include_components, &block)
        elsif include_components && entity.is_a?(sketchup.const_get("ComponentInstance")) &&
              entity.respond_to?(:definition) && entity.definition.respond_to?(:entities)
          walk_top_level_and_groups(entity.definition.entities, include_components: include_components, &block)
        end
      end
    end

    def entity_name_blob(entity)
      parts = []
      parts << entity.name.to_s if entity.respond_to?(:name)
      if entity.respond_to?(:definition) && entity.definition
        parts << entity.definition.name.to_s
      end
      parts.join(" ").downcase
    end

    def bbox_mm_for_entities(entities)
      summaries = entities.map { |entity| entity_summary(entity) }
      overall_bounding_box(summaries)
    end

    def transform_result(entity_ids, entities, requested_delta: nil)
      after = bbox_mm_for_entities(entities)
      {
        entity_ids: entity_ids,
        before_bbox: @last_before_bbox,
        after_bbox: after,
        requested_delta_mm: requested_delta,
        spatial_delta: { bounding_box: after },
        model_revision: 1,
        elapsed_ms: 0,
      }
    end

    def handle_set_layer(payload)
      entity_ids = payload["entity_ids"]
      layer_name = payload["layer"].to_s.strip
      raise ::SuBridge::UndoManager::ValidationError, "entity_ids required" unless entity_ids
      raise ::SuBridge::UndoManager::ValidationError, "layer required" if layer_name.empty?

      model = sketchup.active_model
      layer = model.layers[layer_name] || model.layers.add(layer_name)
      entities = find_entities_by_ids(entity_ids.map(&:to_s))
      entities.each do |entity|
        entity.layer = layer if entity.respond_to?(:layer=)
      end
      {
        entity_ids: entity_ids,
        layer: layer_name,
        spatial_delta: {},
        model_revision: 1,
        elapsed_ms: 0,
      }
    end

    def handle_resolve_entities(payload)
      name = payload["name"].to_s.strip
      name_regex = payload["name_regex"].to_s.strip
      outliner_path = payload["outliner_path"].to_s.strip
      limit = payload.fetch("limit", 50)
      include_components = payload.fetch("include_components", true)

      needle = name.downcase
      regex = name_regex.empty? ? nil : Regexp.new(name_regex, Regexp::IGNORECASE)
      path_needle = outliner_path.downcase

      results = []
      walk_top_level_and_groups(sketchup.active_model.entities, include_components: include_components) do |entity|
        break if results.length >= limit
        blob = entity_name_blob(entity)
        next if !needle.empty? && !blob.include?(needle)
        next if regex && blob !~ regex
        if !path_needle.empty?
          # Best-effort: match path segments against name blob
          next unless path_needle.split(%r{[\\/]+}).all? { |seg| seg.empty? || blob.include?(seg) }
        end
        next if needle.empty? && regex.nil? && path_needle.empty?

        results << entity_summary(entity)
      end

      {
        entity_ids: results.map { |r| r[:entityID] },
        entities: results,
        count: results.length,
        include_components: include_components,
        note: include_components ? nil : "component interiors not searched",
        spatial_delta: { bounding_box: overall_bounding_box(results) },
        model_revision: 1,
        elapsed_ms: 0,
      }
    end

    def handle_measure_clearance(payload)
      id_a = payload["entity_id_a"].to_s
      id_b = payload["entity_id_b"].to_s
      raise ::SuBridge::UndoManager::ValidationError, "entity_id_a required" if id_a.empty?
      raise ::SuBridge::UndoManager::ValidationError, "entity_id_b required" if id_b.empty?

      a, b = find_entities_by_ids([id_a, id_b], include_components: true)
      box_a = entity_summary(a)[:bounding_box]
      box_b = entity_summary(b)[:bounding_box]
      # Axis-aligned clearance in mm (0 if overlapping on an axis)
      dx = axis_gap_mm(box_a, box_b, 0)
      dy = axis_gap_mm(box_a, box_b, 1)
      dz = axis_gap_mm(box_a, box_b, 2)
      clearance = [dx, dy, dz].min
      {
        entity_id_a: id_a,
        entity_id_b: id_b,
        clearance_mm: clearance,
        gaps_mm: { x: dx, y: dy, z: dz },
        bbox_a: box_a,
        bbox_b: box_b,
        spatial_delta: {},
        model_revision: 1,
        elapsed_ms: 0,
      }
    end

    def axis_gap_mm(box_a, box_b, axis)
      a_min = box_a[:min][axis]
      a_max = box_a[:max][axis]
      b_min = box_b[:min][axis]
      b_max = box_b[:max][axis]
      if a_max < b_min
        b_min - a_max
      elsif b_max < a_min
        a_min - b_max
      else
        0.0
      end
    end

    def handle_move_entity(payload)
      entity_ids = payload["entity_ids"]
      delta = payload["delta"] # [dx, dy, dz] in mm

      raise ::SuBridge::UndoManager::ValidationError, "entity_ids required" unless entity_ids
      raise ::SuBridge::UndoManager::ValidationError, "delta required" unless delta

      # Convert delta from mm to inches
      dx = mm_to_inches(delta[0] || 0)
      dy = mm_to_inches(delta[1] || 0)
      dz = mm_to_inches(delta[2] || 0)

      vector = Geom::Vector3d.new(dx, dy, dz)
      transformation = Geom::Transformation.translation(vector)

      entities = find_entities_by_ids(entity_ids)
      @last_before_bbox = bbox_mm_for_entities(entities)
      SuBridge::Entities::EditContext.transform_in_world(entities, transformation)

      transform_result(entity_ids, entities, requested_delta: [delta[0] || 0, delta[1] || 0, delta[2] || 0])
    end

    def handle_rotate_entity(payload)
      entity_ids = payload["entity_ids"]
      center = payload["center"] # [cx, cy, cz] in mm
      axis = payload["axis"] || "+z" # axis string
      angle = payload["angle"] # angle in degrees

      raise ::SuBridge::UndoManager::ValidationError, "entity_ids required" unless entity_ids
      raise ::SuBridge::UndoManager::ValidationError, "center required" unless center
      raise ::SuBridge::UndoManager::ValidationError, "angle required" unless angle

      # Convert center from mm to inches
      cx = mm_to_inches(center[0] || 0)
      cy = mm_to_inches(center[1] || 0)
      cz = mm_to_inches(center[2] || 0)
      center_pt = Geom::Point3d.new(cx, cy, cz)

      # Parse axis
      axis_vector = case axis.to_s.downcase
                    when "+x", "x" then Geom::Vector3d.new(1, 0, 0)
                    when "-x" then Geom::Vector3d.new(-1, 0, 0)
                    when "+y", "y" then Geom::Vector3d.new(0, 1, 0)
                    when "-y" then Geom::Vector3d.new(0, -1, 0)
                    when "+z", "z" then Geom::Vector3d.new(0, 0, 1)
                    when "-z" then Geom::Vector3d.new(0, 0, -1)
                    else raise ::SuBridge::UndoManager::ValidationError, "Invalid axis: #{axis}"
                    end

      # Convert angle from degrees to radians
      angle_rad = angle * Math::PI / 180.0

      transformation = Geom::Transformation.rotation(center_pt, axis_vector, angle_rad)

      entities = find_entities_by_ids(entity_ids)
      @last_before_bbox = bbox_mm_for_entities(entities)
      SuBridge::Entities::EditContext.transform_in_world(entities, transformation)

      transform_result(entity_ids, entities)
    end

    def handle_scale_entity(payload)
      entity_ids = payload["entity_ids"]
      center = payload["center"] # [cx, cy, cz] in mm
      scale = payload["scale"] # uniform scale factor or [sx, sy, sz]

      raise ::SuBridge::UndoManager::ValidationError, "entity_ids required" unless entity_ids
      raise ::SuBridge::UndoManager::ValidationError, "center required" unless center
      raise ::SuBridge::UndoManager::ValidationError, "scale required" unless scale

      # Convert center from mm to inches
      cx = mm_to_inches(center[0] || 0)
      cy = mm_to_inches(center[1] || 0)
      cz = mm_to_inches(center[2] || 0)
      center_pt = Geom::Point3d.new(cx, cy, cz)

      # Parse scale factor(s)
      if scale.is_a?(Numeric)
        sx = sy = sz = scale.to_f
      elsif scale.is_a?(Array) && scale.length == 3
        sx = scale[0].to_f
        sy = scale[1].to_f
        sz = scale[2].to_f
      else
        raise ::SuBridge::UndoManager::ValidationError, "scale must be a number or [sx, sy, sz]"
      end

      transformation = Geom::Transformation.scaling(center_pt, sx, sy, sz)

      entities = find_entities_by_ids(entity_ids)
      @last_before_bbox = bbox_mm_for_entities(entities)
      SuBridge::Entities::EditContext.transform_in_world(entities, transformation)

      transform_result(entity_ids, entities)
    end

    def handle_copy_entity(payload)
      entity_ids = payload["entity_ids"]
      delta = payload["delta"] # [dx, dy, dz] in mm

      raise ::SuBridge::UndoManager::ValidationError, "entity_ids required" unless entity_ids
      raise ::SuBridge::UndoManager::ValidationError, "delta required" unless delta

      dx = mm_to_inches(delta[0] || 0)
      dy = mm_to_inches(delta[1] || 0)
      dz = mm_to_inches(delta[2] || 0)
      transformation = Geom::Transformation.translation(Geom::Vector3d.new(dx, dy, dz))

      original_entities = find_entities_by_ids(entity_ids)
      @last_before_bbox = bbox_mm_for_entities(original_entities)
      copies = original_entities.map { |entity| SuBridge::Entities::EditContext.duplicate(entity) }
      SuBridge::Entities::EditContext.transform_in_world(copies, transformation)

      new_entity_ids = copies.map { |copy| copy.entityID.to_s }
      transform_result(new_entity_ids, copies, requested_delta: [delta[0] || 0, delta[1] || 0, delta[2] || 0])
    end

    def handle_move_into_group(payload)
      entity_ids = payload["entity_ids"]
      target_id = payload["target_id"]
      raise ::SuBridge::UndoManager::ValidationError, "entity_ids required" unless entity_ids
      raise ::SuBridge::UndoManager::ValidationError, "target_id required" unless target_id

      target = find_entities_by_ids([target_id.to_s]).first
      entities = find_entities_by_ids(entity_ids.map(&:to_s))
      moved = SuBridge::Entities::EditContext.move_into(entities, target)
      {
        entity_ids: moved.map { |entity| entity.entityID.to_s },
        replaced_ids: entity_ids.map(&:to_s),
        target: target.respond_to?(:name) ? target.name.to_s : target_id.to_s,
        spatial_delta: {},
        model_revision: 1,
        elapsed_ms: 0,
      }
    end

    def handle_export_gltf(payload)
      output_path = payload["output_path"]
      include_textures = payload.fetch("include_textures", true)

      raise ::SuBridge::UndoManager::ValidationError, "output_path required" unless output_path

      # SketchUp's GLTF exporter is available via the SketchupExchange gem
      # or we can use the built-in 3D warehouse export options
      # For now, use SketchUp's native export functionality
      model = sketchup.active_model

      # Ensure output path has .gltf or .glb extension
      unless output_path.end_with?(".gltf", ".glb")
        output_path = output_path + ".glb"
      end

      # Use SketchUp's native GLTF export (available in SketchUp 2021+)
      options = {
        "exportTextures" => include_textures,
        "binary" => output_path.end_with?(".glb"),
      }

      # SketchUp exports to a temporary location then we move it
      temp_path = output_path + ".tmp"

      begin
        # Call SketchUp's GLTF exporter
        # The exporter is accessed via the Model export method
        status = model.export(temp_path, options)

        unless status
          raise ::SuBridge::UndoManager::ValidationError, "GLTF export failed - SketchUp may not support this format"
        end

        # Rename temp file to final path
        ::FileUtils.mv(temp_path, output_path) if ::File.exist?(temp_path)

        {
          entity_ids: [],
          spatial_delta: {},
          model_revision: 1,
          elapsed_ms: 0,
          export_info: {
            format: "gltf",
            output_path: output_path,
            include_textures: include_textures,
          },
        }
      rescue => e
        # Clean up temp file if it exists
        ::FileUtils.rm_f(temp_path) if defined?(::FileUtils)
        raise ::SuBridge::UndoManager::ValidationError, "GLTF export failed: #{e.message}"
      end
    end

    def handle_export_ifc(payload)
      output_path = payload["output_path"]

      raise ::SuBridge::UndoManager::ValidationError, "output_path required" unless output_path

      # Ensure output path has .ifc extension
      unless output_path.end_with?(".ifc")
        output_path = output_path + ".ifc"
      end

      model = sketchup.active_model

      begin
        # SketchUp IFC export
        # Note: IFC export requires SketchUp Pro or the IFC extension
        options = {
          "exportLayers" => true,
          "exportSelectionOnly" => false,
        }

        status = model.export(output_path, options)

        unless status
          raise ::SuBridge::UndoManager::ValidationError, "IFC export failed - ensure SketchUp Pro is activated or IFC extension is installed"
        end

        {
          entity_ids: [],
          spatial_delta: {},
          model_revision: 1,
          elapsed_ms: 0,
          export_info: {
            format: "ifc",
            output_path: output_path,
          },
        }
      rescue => e
        raise ::SuBridge::UndoManager::ValidationError, "IFC export failed: #{e.message}"
      end
    end
  end
end
