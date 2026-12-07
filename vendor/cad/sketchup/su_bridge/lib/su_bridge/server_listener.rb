# frozen_string_literal: true

require "socket"
require "json"
require "time"
require "securerandom"

module SuBridge
  # Non-blocking socket server for receiving JSON-RPC requests.
  # Uses UI.start_timer for deferred execution to keep SketchUp responsive.
  # Keep-alive: clients may send multiple newline-delimited requests on one socket.
  class ServerListener
    SOCKET_PATH = "/tmp/su_bridge.sock"
    TIMER_INTERVAL = 0.05 # seconds — faster accept/read polling
    PROTOCOL_VERSION = "1.1"
    SERVER_VERSION = "1.1.0"
    RECONNECT_DELAY = 1.0
    MAX_RECONNECT_ATTEMPTS = 3
    MAX_BUFFER_BYTES = 1_048_576

    def initialize
      @socket = nil
      @running = false
      @stopped = false
      @connected_clients = []
      @client_buffers = {}
      @last_ping_time = nil
      @reconnect_attempts = 0
      @socket_valid = false
    end

    def start
      return if @running
      return unless defined?(UI) && defined?(UI.start_timer)

      setup_socket
      @running = true
      @reconnect_attempts = 0
      schedule_polling
      puts "[su_bridge] Server started on #{SOCKET_PATH} (keep-alive)"
    end

    def stop
      @running = false
      @stopped = true
      @socket_valid = false
      @connected_clients.each { |client| close_client(client) }
      @connected_clients.clear
      @client_buffers.clear
      close_socket
      puts "[su_bridge] Server stopped"
    end

    def running?
      @running
    end

    private

    def setup_socket
      close_socket
      File.delete(SOCKET_PATH) if File.exist?(SOCKET_PATH)

      begin
        @socket = UNIXServer.new(SOCKET_PATH)
        @socket.listen(5)
        @socket.autoclose = false
        @socket_valid = true
        @reconnect_attempts = 0
        puts "[su_bridge] Socket ready on #{SOCKET_PATH}"
      rescue => e
        @socket_valid = false
        puts "[su_bridge] Socket setup error: #{e.message}"
        raise
      end
    end

    def close_socket
      if @socket
        begin
          @socket.close
        rescue => e
          puts "[su_bridge] Socket close error: #{e.message}"
        end
        @socket = nil
      end
    end

    def schedule_polling
      return if @stopped
      UI.start_timer(TIMER_INTERVAL, false) do
        poll_socket
        schedule_polling if @running && !@stopped
      end
    end

    def poll_socket
      return unless @running
      unless socket_healthy?
        handle_socket_disconnect
        return
      end

      accept_new_clients
      service_connected_clients
    rescue => e
      puts "[su_bridge] Error polling socket: #{e.message}"
    end

    def accept_new_clients
      loop do
        io = IO.select([@socket], nil, nil, 0)
        break unless io && !io[0].empty?

        client = @socket.accept_nonblock
        client.autoclose = false if client.respond_to?(:autoclose=)
        @connected_clients << client
        @client_buffers[client] = +""
      rescue IO::EAGAINWaitReadable, Errno::EAGAIN, Errno::EWOULDBLOCK
        break
      rescue Errno::EBADF, IOError => e
        puts "[su_bridge] Socket invalid during accept: #{e.message}"
        handle_socket_disconnect
        break
      end
    end

    def service_connected_clients
      return if @connected_clients.empty?

      readable, _, errored = IO.select(@connected_clients, nil, @connected_clients, 0)
      (errored || []).each { |client| close_client(client) }
      (readable || []).each { |client| read_from_client(client) }
    rescue IOError, Errno::EBADF => e
      puts "[su_bridge] Client select error: #{e.message}"
    end

    def read_from_client(client)
      chunk = client.read_nonblock(65536)
      if chunk.nil? || chunk.empty?
        close_client(client)
        return
      end

      buffer = (@client_buffers[client] ||= +"")
      buffer << chunk
      if buffer.bytesize > MAX_BUFFER_BYTES
        puts "[su_bridge] Client buffer overflow; closing"
        close_client(client)
        return
      end

      while (newline_at = buffer.index("\n"))
        line = buffer.slice!(0, newline_at + 1)
        handle_request_line(client, line)
      end
    rescue IO::EAGAINWaitReadable, Errno::EAGAIN, Errno::EWOULDBLOCK
      # partial read — wait for next poll
    rescue EOFError, Errno::EPIPE, Errno::ECONNRESET, IOError => e
      puts "[su_bridge] Client disconnected: #{e.message}"
      close_client(client)
    rescue => e
      puts "[su_bridge] Error reading client: #{e.message}"
      close_client(client)
    end

    def handle_request_line(client, line)
      request = nil
      begin
        trimmed = line.strip
        return if trimmed.empty?

        request = JSON.parse(trimmed)
        response = process_request(request)
        client.write(JSON.generate(response) + "\n")
      rescue JSON::ParserError => e
        error_response = SuBridge::JsonRpcHandler.error_response(
          -32001,
          "Invalid JSON: #{e.message}",
          request&.dig("id")
        )
        client.write(JSON.generate(error_response) + "\n")
      rescue Errno::EPIPE, Errno::ECONNRESET, IOError => e
        puts "[su_bridge] Client write failed: #{e.message}"
        close_client(client)
      rescue => e
        puts "[su_bridge] Error handling request: #{e.message}"
        error_response = SuBridge::JsonRpcHandler.error_response(
          -32000,
          "Internal error: #{e.message}",
          request.is_a?(Hash) ? request["id"] : nil
        )
        begin
          client.write(JSON.generate(error_response) + "\n")
        rescue
          close_client(client)
        end
      end
    end

    def close_client(client)
      begin
        client.close unless client.closed?
      rescue
        # ignore
      end
      @connected_clients.delete(client)
      @client_buffers.delete(client)
    end

    def socket_healthy?
      return false unless @socket
      return false unless @socket_valid
      unless File.exist?(SOCKET_PATH)
        puts "[su_bridge] Socket file missing"
        @socket_valid = false
        return false
      end
      true
    rescue => e
      puts "[su_bridge] Socket health check failed: #{e.message}"
      @socket_valid = false
      false
    end

    def handle_socket_disconnect
      return if @stopped
      @socket_valid = false
      @connected_clients.each { |client| close_client(client) }
      @connected_clients.clear
      close_socket

      if @running && @reconnect_attempts < MAX_RECONNECT_ATTEMPTS
        @reconnect_attempts += 1
        puts "[su_bridge] Attempting reconnect (#{@reconnect_attempts}/#{MAX_RECONNECT_ATTEMPTS})..."
        UI.start_timer(RECONNECT_DELAY, false) do
          attempt_reconnect unless @stopped
        end
      elsif @reconnect_attempts >= MAX_RECONNECT_ATTEMPTS
        puts "[su_bridge] Max reconnect attempts reached. Run .start to restart."
      end
    end

    def attempt_reconnect
      return if @stopped
      return unless @running
      begin
        setup_socket
        puts "[su_bridge] Reconnected successfully"
      rescue => e
        puts "[su_bridge] Reconnect failed: #{e.message}"
        handle_socket_disconnect
      end
    end

    def process_request(request)
      method = request["method"]
      id = request["id"]
      params = request["params"] || {}

      case method
      when "ping"
        handle_ping(params, id)
      when "handshake"
        handle_handshake(params, id)
      when "execute_operation"
        handle_execute_operation(params, id)
      when "execute_operations"
        handle_execute_operations(params, id)
      else
        SuBridge::JsonRpcHandler.error_response(
          -32000,
          "Unknown method: #{method}",
          id
        )
      end
    end

    def handle_ping(params, id)
      @last_ping_time = Time.now
      SuBridge::JsonRpcHandler.success_response({
        status: "pong",
        server_version: SERVER_VERSION,
        protocol_version: PROTOCOL_VERSION,
        keep_alive: true,
        timestamp: params["timestamp"],
        server_time: Time.now.to_f,
        socket_valid: @socket_valid,
      }, id)
    end

    def handle_handshake(params, id)
      client_version = params["client_version"] || "unknown"
      SuBridge::JsonRpcHandler.success_response({
        status: "handshake_complete",
        server_version: SERVER_VERSION,
        protocol_version: PROTOCOL_VERSION,
        keep_alive: true,
        client_version: client_version,
      }, id)
    end

    def handle_execute_operation(params, id)
      operation_id = params["operation_id"] || "op_#{SecureRandom.hex(4)}"
      operation_type = params["operation_type"]
      payload = params["payload"] || {}
      rollback_on_failure = params.fetch("rollback_on_failure", true)

      result = CommandDispatcher.new.dispatch_operation(
        operation_id,
        operation_type,
        payload,
        rollback_on_failure
      )

      if result["jsonrpc"] == "2.0" && result.key?("error")
        result["id"] = id
        return result
      end

      SuBridge::JsonRpcHandler.success_response(result, id)
    rescue => e
      SuBridge::JsonRpcHandler.error_response(
        error_code_for(e),
        e.message,
        id,
        {
          operation_id: operation_id,
          rollback_status: rollback_on_failure ? "completed" : "skipped",
          model_revision: 1,
        }
      )
    end

    def handle_execute_operations(params, id)
      result = CommandDispatcher.new.dispatch_operations_batch(params)
      if result.is_a?(Hash) && result["jsonrpc"] == "2.0" && result.key?("error")
        result["id"] = id
        return result
      end
      SuBridge::JsonRpcHandler.success_response(result, id)
    rescue => e
      SuBridge::JsonRpcHandler.error_response(
        error_code_for(e),
        e.message,
        id,
        { model_revision: 1 }
      )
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
  end
end
